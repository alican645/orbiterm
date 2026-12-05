import AppKit
import CoreImage
import CryptoKit
import Foundation
import SwiftTerm
import WebKit

// Remote control from the web (Settings › Privacy, off by default): a browser paired with this Mac sees its AI sessions
// on remote.orbiterm.dev/remote/. The API only relays (orbiterm-api src/remote.ts): it never has a key, and reads nothing
// but the relay's envelope.
//
//   Mac ──wss /v1/remote/host──▶ API ◀──wss /v1/remote/web── browser
//
// Pairing: Settings shows <site>/remote/#pair=<device id>.<P>, as a link and a QR code. P is 32 random bytes; the part
// after # never reaches a server. P pairs ONE browser: after it, this Mac gives that browser its own key K (kept by both)
// and makes a new P, so a link left in a browser's history pairs nothing more. Forgetting a browser deletes its K.
//
// Every relay payload `d` is base64url bytes. A browser starts in the clear:
//   browser → Mac  {"v":1,"t":"hello","b":<browser id>,"k":"pair"|"key","n":<16 random bytes, b64url>}
//   Mac → browser  {"v":1,"t":"hello","n":<16 random bytes>}            or {"v":1,"t":"error","e":"unpaired"|"full"} and bye
// Both then derive, with HKDF-SHA256 (ikm: P or K, salt: n_browser ‖ n_mac, info: "orbiterm-remote v1 " + browser id),
// 64 bytes: browser→Mac key, then Mac→browser key (AES-256-GCM). Each sealed frame is
//   0x01 ‖ seq (8 bytes, big-endian) ‖ ciphertext ‖ tag     nonce: 4 zero bytes ‖ seq, additional data: the 9-byte header
// and seq counts from 0 in each direction: a frame out of turn (replayed, dropped, reordered) ends the connection.
// Sealed messages are JSON. The browser's first is {"t":"auth","name":…}; a wrong key fails it and the Mac says bye.
//   Mac → browser  {"t":"paired","key":<K>}  (pairing only)   {"t":"sessions","list":[…]}   {"t":"error","e":…}
//   browser → Mac  {"t":"sessions"} (send the list again)
//                  {"t":"prompt","id":<the browser's own tag>,"sid":<session id>,"text":…}: typed into that session by the safe
//                  path of "Ask <AI> to fix" (Mcp.askFromApp: idle, in front, input empty, permissions not bypassed), never
//                  into a hidden one; answered with {"t":"result","id":…,"ok":true} or {"t":"result","id":…,"ok":false,"error":…}
//                  {"t":"answer","id":…,"nonce":…,"choice":<option number>}: an approval answered (below), the same result
//                  {"t":"watch","sid":…} / {"t":"unwatch"}: the session's live terminal, read only (one per browser tab)
//   Mac → browser  {"t":"term","sid":…,"cols":…,"rows":…,"full":<bool>,"data":<text with escape codes>}: its screen, as its
//                  terminal here draws it (RemoteScreen: rows masked, nothing but text and colours), at most every 50 ms;
//                  {"t":"unwatched","sid":…}: it stopped (hidden from the web, ended, refused). The browser never sizes the
//                  pty or types into it: the only input is the prompt and the approval answers above.
// A waiting Claude Code or Codex session whose menu ApprovalPrompt reads gets, in the list, "approval": {"nonce", "question",
// "detail":[…], "options":[{"n","label"}]}: only Yes and No, never an option that keeps a permission or switches a mode.
// An answer goes in only through every gate: the nonce is one this Mac made (it alone says which session), unused (one
// answer, right or wrong) and under 10 minutes old; the session still waits since the moment of the offer; the same menu,
// with that option, is on its screen; the AI is in front of its session; its permissions aren't bypassed. Then the
// option's key (checked by hand per tool: ApprovalPrompt) is typed, and it's ok once the menu went away.
@MainActor
final class RemoteControl: NSObject {
    static let shared = RemoteControl()
    var onChange: (() -> Void)?

    static let maxBrowsers = 10
    static let offerLife: TimeInterval = 600

    /// An approval offered to the browsers: the session's, as it was when offered.
    private struct Offer {
        let nonce: String
        let since: Double
        let prompt: ApprovalPrompt
        let made: Date
        var checked: Date
    }

    struct Browser: Codable {
        let id: String
        var key: String
        var name: String
        let added: Double
        var seen: Double
    }
    private struct Store: Codable {
        var pair: String
        var browsers: [Browser]
    }
    private final class Conn {
        let browser: String
        var pairing = false
        var tx: SymmetricKey?
        var rx: SymmetricKey?
        var txSeq: UInt64 = 0
        var rxSeq: UInt64 = 0
        var authed = false
        /// The session whose terminal it watches, and what it was sent of it last (its rows, cursor and size).
        var watching: String?
        var shown: (lines: [String], cursor: [Int], size: [Int])?
        init(browser: String) { self.browser = browser }
    }

    private(set) var enabled = UserDefaults.standard.bool(forKey: "remoteControl")
    private var hidden = Set(UserDefaults.standard.stringArray(forKey: "remoteHidden") ?? [])
    private var signedIn = false
    private var reachable = false
    private var task: URLSessionWebSocketTask?
    private var opening = false
    private var delay: TimeInterval = 2
    private var retry: DispatchWorkItem?
    private var pinger: Timer?
    private var conns: [String: Conn] = [:]
    private var briefs: [SessionBrief] = []
    private var lastRows = ""
    private var item: NSStatusItem?
    private var qr: (link: String, png: String)?
    private var offers: [String: Offer] = [:]
    private var recheck: DispatchWorkItem?
    private var rechecked: [String: Int] = [:]
    /// Sessions an answer is being typed into: no offer, no second answer, until it's done (a second key after the menu
    /// closed would land in the input box).
    private var answering = Set<String>()
    /// The terminals watched from the web, by session: each tells (setProcessOutputHandler) when its program printed.
    private var mirrors: [String: ChatTerminalView] = [:]
    private var drawing = Set<String>()

    /// The remote control's site, an origin of its own (no other page of orbiterm.dev shares its keys):
    /// remote.orbiterm.dev, remote-staging.orbiterm.dev for the staging build, or (development and the staging build only,
    /// as for the API) ORBITERM_WEB_URL, then Info.plist's OrbitermWebURL.
    static let site: String = {
        let id = Bundle.main.bundleIdentifier
        let staging = id?.hasSuffix(".staging") == true
        let mayRedirect = id == nil || staging
        let raw = (mayRedirect ? ProcessInfo.processInfo.environment["ORBITERM_WEB_URL"] : nil)
            ?? Bundle.main.object(forInfoDictionaryKey: "OrbitermWebURL") as? String
            ?? (staging ? "https://remote-staging.orbiterm.dev" : "https://remote.orbiterm.dev")
        return raw.hasSuffix("/") ? String(raw.dropLast()) : raw
    }()

    // MARK: keys, kept in one file readable by this user only (KeyFile, 0600), one per API like the device token

    private var fileName: String { "remote-" + Cloud.shared.apiName + ".json" }
    private lazy var store: Store = {
        if let d = KeyFile.load(fileName), let s = try? JSONDecoder().decode(Store.self, from: d), Self.bytes(s.pair)?.count == 32 { return s }
        // Written at once: the link shown is the one a restart still knows. `fresh`: two copies starting together keep one.
        let s = Store(pair: Self.random(32), browsers: [])
        if let d = try? JSONEncoder().encode(s), !KeyFile.save(fileName, d, fresh: true),
           let d = KeyFile.load(fileName), let other = try? JSONDecoder().decode(Store.self, from: d) { return other }
        return s
    }()
    private func save() {
        if let d = try? JSONEncoder().encode(store) { KeyFile.save(fileName, d) }
    }

    private var deviceKey: String { "remoteDevice-" + Cloud.shared.apiName }
    private var deviceId: String? {
        get { UserDefaults.standard.string(forKey: deviceKey) }
        set { UserDefaults.standard.set(newValue, forKey: deviceKey) }
    }

    var link: String? {
        guard enabled, let id = deviceId else { return nil }
        return "\(Self.site)/remote/#pair=\(id).\(store.pair)"
    }

    // MARK: the switch, the browsers, hidden sessions

    func setEnabled(_ on: Bool) {
        guard on != enabled else { return }
        enabled = on
        UserDefaults.standard.set(on, forKey: "remoteControl")
        if on { _ = store } // the pairing key exists, on disk, from the moment the switch is on
        refresh()
        changed()
    }

    func newLink() {
        store.pair = Self.random(32)
        save()
        changed()
    }

    func forget(_ id: String) {
        store.browsers.removeAll { $0.id == id }
        save()
        for (c, conn) in conns where conn.browser == id { bye(c) }
        changed()
    }

    func disconnectAll() {
        for c in conns.keys { bye(c) }
        changed()
    }

    func setHidden(_ sid: String, _ on: Bool) {
        if on { hidden.insert(sid) } else { hidden.remove(sid) }
        UserDefaults.standard.set(Array(hidden), forKey: "remoteHidden")
        pushSessions(force: true)
        retap()
        changed()
    }

    /// The engine's sessions changed (MainWindowController.apply).
    func update(_ list: [SessionBrief]) {
        briefs = list.filter { $0.live && $0.status != "ended" }
        // Ended sessions keep no "hidden" mark.
        let ids = Set(list.map(\.id))
        if !hidden.isSubset(of: ids), !list.isEmpty {
            hidden.formIntersection(ids)
            UserDefaults.standard.set(Array(hidden), forKey: "remoteHidden")
        }
        pushSessions(force: false)
        retap()
    }

    /// Cloud's state changed: hosted while the switch is on, signed in, and the API answers.
    func sync(_ s: Cloud.State) {
        signedIn = s.registered == true && s.hackerName != nil
        reachable = s.reachable
        refresh()
    }

    private func refresh() {
        if enabled, signedIn, reachable { open() } else if !enabled || !signedIn { close() }
    }

    // MARK: the host socket

    private func open() {
        guard task == nil, !opening else { return }
        opening = true
        retry?.cancel()
        Task {
            defer { opening = false }
            let r = await Cloud.shared.social("POST", "v1/remote/ticket", body: [String: Any]()) as? [String: Any]
            guard enabled, signedIn, let ticket = r?["ticket"] as? String else { return later() }
            if let dev = r?["device"] as? String, UUID(uuidString: dev) != nil, dev != deviceId {
                deviceId = dev
                changed()
            }
            var c = URLComponents(url: AccessKey.api.appendingPathComponent("v1/remote/host"), resolvingAgainstBaseURL: false)!
            c.scheme = AccessKey.api.scheme == "https" ? "wss" : "ws"
            c.queryItems = [URLQueryItem(name: "ticket", value: ticket)]
            if let proof = AccessKey.proof(ticket: ticket) { c.queryItems?.append(URLQueryItem(name: "ak", value: proof)) }
            let t = URLSession.shared.webSocketTask(with: AccessKey.request(c.url!))
            task = t
            t.resume()
            receive(t)
            ping(t)
            changed()
        }
    }

    private func close() {
        retry?.cancel()
        retry = nil
        pinger?.invalidate()
        pinger = nil
        guard let t = task else { return }
        task = nil
        conns.removeAll()
        retap()
        t.cancel(with: .goingAway, reason: nil)
        changed()
    }

    private func later() {
        guard enabled, signedIn else { return }
        let w = DispatchWorkItem { [weak self] in Task { @MainActor in self?.open() } }
        retry = w
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: w)
        delay = min(delay * 2, 60)
    }

    private func drop(_ t: URLSessionWebSocketTask) {
        guard task === t else { return }
        task = nil
        pinger?.invalidate()
        pinger = nil
        conns.removeAll()
        retap()
        t.cancel(with: .goingAway, reason: nil)
        changed()
        later()
    }

    private func receive(_ t: URLSessionWebSocketTask) {
        t.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.task === t else { return }
                switch result {
                case let .success(.string(text)):
                    self.delay = 2
                    self.relay(text)
                    self.receive(t)
                case .success:
                    self.receive(t)
                case .failure:
                    self.drop(t)
                }
            }
        }
    }

    /// The API pings every 30 s; this side checks too, so a socket that died silently (sleep, a network switch) is noticed.
    private func ping(_ t: URLSessionWebSocketTask) {
        pinger?.invalidate()
        pinger = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.task === t else { return }
                t.sendPing { error in
                    guard error != nil else { return }
                    Task { @MainActor in self.drop(t) }
                }
            }
        }
    }

    private func envelope(_ msg: [String: Any]) {
        guard let t = task, let data = try? JSONSerialization.data(withJSONObject: msg) else { return }
        t.send(.string(String(decoding: data, as: UTF8.self))) { _ in }
    }

    private func bye(_ c: String) {
        conns[c] = nil
        envelope(["t": "bye", "c": c])
        retap()
        paintItem()
    }

    // MARK: the relay's frames

    private func relay(_ text: String) {
        guard let m = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any], let c = m["c"] as? String else { return }
        switch m["t"] as? String {
        case "join":
            guard let b = m["b"] as? String else { return }
            conns[c] = Conn(browser: b)
        case "leave":
            if conns.removeValue(forKey: c)?.authed == true { changed() }
            retap()
        case "from":
            guard let conn = conns[c], let d = m["d"] as? String, let bytes = Self.bytes(d) else { return }
            if conn.rx == nil { hello(c, conn, bytes) } else { sealed(c, conn, bytes) }
        default:
            break
        }
    }

    private func hello(_ c: String, _ conn: Conn, _ bytes: Data) {
        guard let h = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any], h["v"] as? Int == 1, h["t"] as? String == "hello",
              h["b"] as? String == conn.browser, let nb = (h["n"] as? String).flatMap(Self.bytes), nb.count == 16
        else { return bye(c) }
        let secret: String
        switch h["k"] as? String {
        case "key":
            guard let b = store.browsers.first(where: { $0.id == conn.browser }) else { return refuse(c, "unpaired") }
            secret = b.key
        case "pair":
            guard store.browsers.count < Self.maxBrowsers else { return refuse(c, "full") }
            secret = store.pair
            conn.pairing = true
        default:
            return bye(c)
        }
        guard let ikm = Self.bytes(secret) else { return bye(c) }
        let nm = Data((0 ..< 16).map { _ in UInt8.random(in: 0 ... 255) })
        let (rx, tx) = Self.keys(ikm: ikm, nBrowser: nb, nMac: nm, browser: conn.browser)
        conn.rx = rx
        conn.tx = tx
        plain(c, ["v": 1, "t": "hello", "n": Self.b64(nm)])
    }

    private func refuse(_ c: String, _ why: String) {
        plain(c, ["v": 1, "t": "error", "e": why])
        bye(c)
    }

    private func plain(_ c: String, _ msg: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: msg) else { return }
        envelope(["t": "to", "c": c, "d": Self.b64(data)])
    }

    private func sealed(_ c: String, _ conn: Conn, _ bytes: Data) {
        guard let rx = conn.rx, let body = Self.open(bytes, key: rx, seq: conn.rxSeq),
              let m = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        else { return bye(c) }
        conn.rxSeq += 1
        let now = Date().timeIntervalSince1970
        guard conn.authed else {
            guard m["t"] as? String == "auth" else { return bye(c) }
            let name = Self.label(m["name"] as? String)
            conn.authed = true
            if conn.pairing {
                // The link did its one job: this browser gets its own key, and the link a new one.
                let key = Self.random(32)
                store.browsers.removeAll { $0.id == conn.browser }
                store.browsers.append(Browser(id: conn.browser, key: key, name: name, added: now, seen: now))
                store.pair = Self.random(32)
                save()
                seal(c, conn, ["t": "paired", "key": key])
            } else if let i = store.browsers.firstIndex(where: { $0.id == conn.browser }) {
                store.browsers[i].seen = now
                store.browsers[i].name = name
                save()
            }
            seal(c, conn, ["t": "sessions", "list": rows()])
            changed()
            return
        }
        switch m["t"] as? String {
        case "sessions": seal(c, conn, ["t": "sessions", "list": rows()])
        case "prompt": prompt(c, conn, m)
        case "answer": answer(c, conn, m)
        case "watch": watch(c, conn, m)
        case "unwatch":
            conn.watching = nil
            conn.shown = nil
            retap()
        default: seal(c, conn, ["t": "error", "e": "unsupported"])
        }
    }

    /// A command's answer, to the browser that sent it.
    private func replier(_ c: String, _ conn: Conn, _ m: [String: Any]) -> (String?) -> Void {
        let id = String((m["id"] as? String ?? "").prefix(40))
        return { [weak self] (error: String?) in
            // The browser may have gone (or come back as another connection) while the command ran.
            guard let self, self.conns[c] === conn else { return }
            var r: [String: Any] = ["t": "result", "id": id, "ok": error == nil]
            if let error { r["error"] = error }
            self.seal(c, conn, r)
        }
    }

    private func answer(_ c: String, _ conn: Conn, _ m: [String: Any]) {
        let reply = replier(c, conn, m)
        // The session is the one this Mac offered the nonce for: nothing the browser says picks it.
        guard let nonce = m["nonce"] as? String, let (sid, offer) = offers.first(where: { $0.value.nonce == nonce }) else {
            return reply("That approval isn't open any more. Nothing was pressed.")
        }
        // One answer per nonce, right or wrong: a new one comes with the next list.
        offers[sid] = nil
        guard answering.insert(sid).inserted else { return reply("Another answer to this session is on its way. Nothing was pressed.") }
        let done = { [weak self] (why: String?) in
            self?.answering.remove(sid)
            reply(why)
            self?.pushSessions(force: true)
        }
        guard Date().timeIntervalSince(offer.made) < Self.offerLife else { return done("That approval was offered more than 10 minutes ago. Nothing was pressed.") }
        guard !hidden.contains(sid), let n = m["choice"] as? Int, let option = offer.prompt.options.first(where: { $0.n == n }) else {
            return done("That isn't one of the options offered. Nothing was pressed.")
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let why = McpTools.answerFromWeb(sid, since: offer.since, fingerprint: offer.prompt.fingerprint, option: option)
            DispatchQueue.main.async { MainActor.assumeIsolated { done(why) } }
        }
    }

    private func prompt(_ c: String, _ conn: Conn, _ m: [String: Any]) {
        let reply = replier(c, conn, m)
        guard let sid = m["sid"] as? String, let text = m["text"] as? String,
              briefs.contains(where: { $0.id == sid }), !hidden.contains(sid)
        else { return reply("That session isn't shown on the web.") }
        // askFromApp waits for the screen to show the text: off the main thread, as WorktreeShip's ask.
        DispatchQueue.global(qos: .userInitiated).async {
            let r = McpTools.askFromApp(sid, text)
            DispatchQueue.main.async { MainActor.assumeIsolated { reply(r.ok ? nil : r.text) } }
        }
    }

    // MARK: the live terminal (read only: see RemoteScreen)

    private func watch(_ c: String, _ conn: Conn, _ m: [String: Any]) {
        let sid = m["sid"] as? String ?? ""
        guard briefs.contains(where: { $0.id == sid }), !hidden.contains(sid), terminal(sid) != nil else {
            return seal(c, conn, ["t": "unwatched", "sid": String(sid.prefix(80)), "error": "This session's terminal can't be shown on the web."])
        }
        conn.watching = sid
        conn.shown = nil
        retap()
        draw(sid)
    }

    /// The terminal of a session the app runs itself (a pty session); one in a screen session an older build left isn't shown.
    private func terminal(_ sid: String) -> ChatTerminalView? {
        McpTools.targets().first { $0.brief.id == sid }.flatMap { Sessions.live[$0.screen]?.terminal }
    }

    /// After anything changed (a browser came or went, a session hidden or ended, the switch off): only the terminals still
    /// watched, and only of sessions still shown, keep telling; a browser whose session stopped hears so at once.
    private func retap() {
        var wanted: [String: ChatTerminalView] = [:]
        for (c, conn) in conns {
            guard let sid = conn.watching else { continue }
            if conn.authed, briefs.contains(where: { $0.id == sid }), !hidden.contains(sid), let v = wanted[sid] ?? terminal(sid) {
                wanted[sid] = v
            } else {
                conn.watching = nil
                conn.shown = nil
                if conn.authed { seal(c, conn, ["t": "unwatched", "sid": sid]) }
            }
        }
        for (sid, v) in mirrors where wanted[sid] !== v { v.setProcessOutputHandler(nil) }
        for (sid, v) in wanted where mirrors[sid] !== v {
            // On the terminal's parse thread, after each batch of output: only a note to draw soon.
            v.setProcessOutputHandler { [weak self] in
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.soon(sid) } }
            }
        }
        mirrors = wanted
    }

    private func soon(_ sid: String) {
        guard mirrors[sid] != nil, drawing.insert(sid).inserted else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            MainActor.assumeIsolated {
                self?.drawing.remove(sid)
                self?.draw(sid)
            }
        }
    }

    /// The screen of `sid`'s terminal to each browser watching it: the rows that changed since what it was sent, all of
    /// them for a new watcher or a new size.
    private func draw(_ sid: String) {
        guard let v = mirrors[sid], let snap = v.terminalContentSnapshot(region: .history(maximumScrollbackRows: -1)) else { return }
        let size = [snap.inputState.dimensions.cols, snap.inputState.dimensions.rows]
        let rows = snap.rows.map { r in
            RemoteScreen.Row(wrapped: r.isWrapped, cells: r.cells.map { RemoteScreen.Cell(text: $0.text, width: $0.width, sgr: Self.sgr($0.attribute)) })
        }
        let top = snap.rows.first?.absoluteRow ?? snap.liveTopRow
        let cursor = [max(snap.cursorRow - top, 0), snap.cursorColumn]
        var lines = RemoteScreen.lines(rows, cols: size[0]) { redactMore($0) }
        // The relay takes 256 KB a frame (base64 and JSON on top): a screen too colourful for it goes plain.
        if lines.reduce(0, { $0 + $1.utf8.count }) > 100_000 { lines = RemoteScreen.lines(rows, cols: size[0], plain: true) { redactMore($0) } }
        for (c, conn) in conns where conn.watching == sid {
            let old = conn.shown.flatMap { $0.size == size ? $0.lines : nil }
            guard old != lines || conn.shown?.cursor != cursor else { continue }
            conn.shown = (lines, cursor, size)
            seal(c, conn, ["t": "term", "sid": sid, "cols": size[0], "rows": size[1], "full": old == nil,
                           "data": RemoteScreen.frame(from: old, to: lines, cursor: (cursor[0], cursor[1]))])
        }
    }

    /// A cell's colours and style as SGR parameters ("" for the default).
    nonisolated static func sgr(_ a: Attribute) -> String {
        var p: [String] = []
        let styles: [(CharacterStyle, String)] = [(.bold, "1"), (.dim, "2"), (.italic, "3"), (.underline, "4"), (.inverse, "7"), (.invisible, "8"), (.crossedOut, "9")]
        for (s, code) in styles where a.style.contains(s) { p.append(code) }
        func color(_ c: Attribute.Color, _ base: Int) -> String? {
            switch c {
            case let .ansi256(n): return n < 8 ? "\(base + Int(n))" : n < 16 ? "\(base + 52 + Int(n))" : "\(base + 8);5;\(n)"
            case let .trueColor(r, g, b): return "\(base + 8);2;\(r);\(g);\(b)"
            default: return nil
            }
        }
        if let f = color(a.fg, 30) { p.append(f) }
        if let b = color(a.bg, 40) { p.append(b) }
        return p.joined(separator: ";")
    }

    private func seal(_ c: String, _ conn: Conn, _ msg: [String: Any]) {
        guard let tx = conn.tx, let data = try? JSONSerialization.data(withJSONObject: msg),
              let frame = Self.seal(data, key: tx, seq: conn.txSeq) else { return }
        conn.txSeq += 1
        envelope(["t": "to", "c": c, "d": Self.b64(frame)])
    }

    // MARK: sessions as the browser sees them: masked and clipped as for Claude (Mcp.swift), hidden ones left out

    private func rows() -> [[String: Any]] {
        let shown = briefs.filter { !hidden.contains($0.id) }
        let waiting = Set(shown.filter { $0.status == "waiting" }.map(\.id))
        offers = offers.filter { waiting.contains($0.key) }
        return shown.map { b in
            var row: [String: Any] = ["id": b.id, "ai": WorktreeNudge.aiOf(b) ?? (b.name == "Gemini" ? "gemini" : "ai"), "name": clip(redactMore(WorktreeNudge.name(b)), 40),
                                      "title": clip(redactMore(b.title), 100), "folder": clip(redactMore((b.cwd as NSString).lastPathComponent), 60),
                                      "status": b.status]
            if let w = b.waitingFor, !w.isEmpty { row["waitingFor"] = clip(redactMore(w), 160) }
            if waiting.contains(b.id), let o = offer(b) {
                row["approval"] = ["nonce": o.nonce, "question": clip(redactMore(o.prompt.question), 200),
                                   "detail": o.prompt.detail.map { clip(redactMore($0), 200) },
                                   "options": o.prompt.options.map { ["n": $0.n, "label": $0.label] }] as [String: Any]
            }
            return row
        }
    }

    /// The approval to offer for a waiting session: the one already offered while its menu is the same (the nonce stays,
    /// so the list doesn't change at every look), a new one when the menu is new, none when there's no menu to answer.
    private func offer(_ b: SessionBrief) -> Offer? {
        guard !answering.contains(b.id) else { return nil }
        let now = Date()
        if let o = offers[b.id], o.since == b.statusSince, now.timeIntervalSince(o.checked) < 2, now.timeIntervalSince(o.made) < Self.offerLife { return o }
        guard let (p, since) = McpTools.approvalOffer(b.id) else {
            offers[b.id] = nil
            return nil
        }
        if var o = offers[b.id], o.since == since, o.prompt.fingerprint == p.fingerprint, now.timeIntervalSince(o.made) < Self.offerLife {
            o.checked = now
            offers[b.id] = o
            return o
        }
        let o = Offer(nonce: Self.random(16), since: since, prompt: p, made: now, checked: now)
        offers[b.id] = o
        return o
    }

    /// A session turns "waiting" a moment before its menu is drawn: look again, once a second, ten times per wait.
    private func lookAgain() {
        let missing = briefs.filter { $0.status == "waiting" && !hidden.contains($0.id) && offers[$0.id] == nil && !answering.contains($0.id) }.map { "\($0.id) \($0.statusSince)" }
        rechecked = rechecked.filter { missing.contains($0.key) }
        guard recheck == nil, let key = missing.first(where: { rechecked[$0, default: 0] < 10 }) else { return }
        rechecked[key, default: 0] += 1
        let w = DispatchWorkItem { [weak self] in
            Task { @MainActor in
                self?.recheck = nil
                self?.pushSessions(force: false)
            }
        }
        recheck = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 1, execute: w)
    }

    private func pushSessions(force: Bool) {
        // No browser: nothing read (the screens of waiting sessions included).
        guard conns.values.contains(where: \.authed) else {
            lastRows = ""
            offers.removeAll()
            return
        }
        let list = rows()
        lookAgain()
        let json = (try? JSONSerialization.data(withJSONObject: list, options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? ""
        guard force || json != lastRows else { return }
        lastRows = json
        for (c, conn) in conns where conn.authed { seal(c, conn, ["t": "sessions", "list": list]) }
    }

    // MARK: the page (Settings › Privacy) and the menu bar

    private func changed() {
        paintItem()
        onChange?()
    }

    private var live: [String: Int] {
        var n: [String: Int] = [:]
        for conn in conns.values where conn.authed { n[conn.browser, default: 0] += 1 }
        return n
    }

    var state: [String: Any] {
        let on = live
        var s: [String: Any] = [
            "on": enabled, "hosting": task != nil, "signedIn": signedIn,
            // Off, nothing is read or made: the key file exists only once the switch was turned on.
            "browsers": (enabled ? store.browsers : []).sorted { $0.added > $1.added }.map {
                ["id": $0.id, "name": $0.name, "added": $0.added * 1000, "seen": $0.seen * 1000, "live": on[$0.id] != nil] as [String: Any]
            },
            "sessions": briefs.map { ["id": $0.id, "name": clip(WorktreeNudge.name($0), 40), "title": clip($0.title, 80), "hidden": hidden.contains($0.id)] as [String: Any] },
        ]
        if let l = link {
            s["link"] = l
            s["qr"] = qrPNG(l)
        }
        return s
    }

    var json: String {
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) else { return "null" }
        return String(decoding: data, as: UTF8.self)
    }

    private func qrPNG(_ link: String) -> String? {
        if let qr, qr.link == link { return qr.png }
        guard let f = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        f.setValue(Data(link.utf8), forKey: "inputMessage")
        f.setValue("M", forKey: "inputCorrectionLevel")
        guard let img = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
              let png = NSBitmapImageRep(ciImage: img).representation(using: .png, properties: [:]) else { return nil }
        let url = "data:image/png;base64," + png.base64EncodedString()
        qr = (link, url)
        return url
    }

    @objc private func turnOff() { setEnabled(false) }
    @objc private func disconnectAllAction() { disconnectAll() }

    /// While a browser is connected, a sign in the menu bar: who, and a one-click way to end it.
    private func paintItem() {
        let on = live
        guard enabled, !on.isEmpty else {
            if let item { NSStatusBar.system.removeStatusItem(item) }
            item = nil
            return
        }
        if item == nil { item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength) }
        let title = on.count == 1 ? "A browser is connected to this Mac" : "\(on.count) browsers are connected to this Mac"
        item?.button?.image = NSImage(systemSymbolName: "dot.radiowaves.left.and.right", accessibilityDescription: title)
        item?.button?.toolTip = title
        let menu = NSMenu()
        let head = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        head.isEnabled = false
        menu.addItem(head)
        for b in store.browsers where on[b.id] != nil {
            let row = NSMenuItem(title: b.name, action: nil, keyEquivalent: "")
            row.isEnabled = false
            row.indentationLevel = 1
            menu.addItem(row)
        }
        menu.addItem(.separator())
        let drop = NSMenuItem(title: "Disconnect browsers", action: #selector(disconnectAllAction), keyEquivalent: "")
        drop.target = self
        menu.addItem(drop)
        let off = NSMenuItem(title: "Turn off remote control", action: #selector(turnOff), keyEquivalent: "")
        off.target = self
        menu.addItem(off)
        item?.menu = menu
    }

    // MARK: crypto and encoding (pure; the web page must match it byte for byte: see the header)

    nonisolated static func keys(ikm: Data, nBrowser: Data, nMac: Data, browser: String) -> (browserToMac: SymmetricKey, macToBrowser: SymmetricKey) {
        let out = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: nBrowser + nMac,
                                         info: Data("orbiterm-remote v1 \(browser)".utf8), outputByteCount: 64)
        let raw = out.withUnsafeBytes { Data($0) }
        return (SymmetricKey(data: raw.prefix(32)), SymmetricKey(data: raw.suffix(32)))
    }

    nonisolated static func header(_ seq: UInt64) -> Data { Data([1]) + withUnsafeBytes(of: seq.bigEndian) { Data($0) } }

    nonisolated static func seal(_ plain: Data, key: SymmetricKey, seq: UInt64) -> Data? {
        let head = header(seq)
        guard let nonce = try? AES.GCM.Nonce(data: Data(count: 4) + head.dropFirst()),
              let box = try? AES.GCM.seal(plain, using: key, nonce: nonce, authenticating: head) else { return nil }
        return head + box.ciphertext + box.tag
    }

    nonisolated static func open(_ frame: Data, key: SymmetricKey, seq: UInt64) -> Data? {
        let frame = Data(frame)
        guard frame.count >= 9 + 16, frame.prefix(9) == header(seq),
              let nonce = try? AES.GCM.Nonce(data: Data(count: 4) + frame[1 ..< 9]),
              let box = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: frame[9 ..< frame.count - 16], tag: frame.suffix(16))
        else { return nil }
        return try? AES.GCM.open(box, using: key, authenticating: frame.prefix(9))
    }

    nonisolated static func b64(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    nonisolated static func bytes(_ s: String) -> Data? {
        guard !s.isEmpty, s.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        t += String(repeating: "=", count: (4 - t.count % 4) % 4)
        return Data(base64Encoded: t)
    }

    nonisolated static func random(_ n: Int) -> String {
        var d = Data(count: n)
        let ok = d.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, n, $0.baseAddress!) } == errSecSuccess
        precondition(ok, "no random bytes")
        return b64(d)
    }

    /// A browser's name as it gives it: shown in Settings and the menu, so plain and short.
    nonisolated static func label(_ s: String?) -> String {
        let clean = String((s ?? "").unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }.map(Character.init))
            .trimmingCharacters(in: .whitespaces)
        return clean.isEmpty ? "A browser" : String(clean.prefix(60))
    }
}

/// Settings › Privacy's remote control: the switch (asked natively before it goes on), the link, browsers, hidden sessions.
final class RemotePageBridge: NSObject, WKScriptMessageHandlerWithReply {
    private static var asking = false
    private static var lastAsk: TimeInterval = 0

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true else { return replyHandler(nil, "refused") }
        let body = message.body as? [String: Any] ?? [:]
        MainActor.assumeIsolated {
            let rc = RemoteControl.shared
            switch body["type"] as? String {
            case "state": break
            case "enable":
                let on = body["on"] as? Bool == true
                if !on || Self.confirm() { rc.setEnabled(on) }
            case "newLink": rc.newLink()
            case "forget": if let id = body["id"] as? String { rc.forget(id) }
            case "disconnect": rc.disconnectAll()
            case "hide": if let sid = body["sid"] as? String { rc.setHidden(sid, body["on"] as? Bool == true) }
            case "copy":
                if let l = rc.link {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(l, forType: .string)
                }
            default: return replyHandler(nil, "unknown message")
            }
            replyHandler(rc.state, nil)
        }
    }

    @MainActor private static func confirm() -> Bool {
        // A page can ask again and again: one question at a time, and not more often than every ten seconds.
        let now = ProcessInfo.processInfo.systemUptime
        guard !asking, now - lastAsk >= 10 else { return false }
        asking = true
        defer { asking = false; lastAsk = ProcessInfo.processInfo.systemUptime }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Turn on remote control from the web?"
        alert.informativeText = "A browser you pair with this Mac, by opening its link or scanning its QR code, will see your Claude Code, Codex, Antigravity, Cursor and Gemini CLI sessions: their names, folders and whether they are waiting for you. Everything is encrypted between this Mac and that browser; Orbiterm's server only passes it on. You can hide a session, forget a browser or turn this off at any time."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Turn on")
        return alert.runModal() == .alertSecondButtonReturn
    }
}
