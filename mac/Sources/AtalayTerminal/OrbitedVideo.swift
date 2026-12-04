import CryptoKit
import Foundation
import WebKit

/// Orbited as a pre-rendered video (araştırma/orbited/VIDEO-CONTRACT.md). The API renders each account's season into one MP4
/// in S3; the app only downloads it in the background (the dashboard page asks with `{type:'orbited', op:'sync'}`), checks its
/// size and SHA-256, keeps it in Application Support/atalay-terminal/orbited and plays it through `orbited://video/<sha>.mp4`
/// (OrbitedSchemeHandler, with Range support). The page's card shows only once the file is ready. No rendering here, no remote code.
@MainActor
final class OrbitedVideo {
    static let shared = OrbitedVideo()

    enum State: Equatable {
        case none
        case downloading(got: Int64, total: Int64)
        case failed(String)
        case ready
    }

    struct Offer: Equatable {
        let version: Int
        let url: URL
        let sha: String
        let bytes: Int64
        let posterURL: URL?
    }

    /// Application Support/atalay-terminal/orbited, the staging build's apart (removing one must not remove the other's).
    nonisolated static var folder: URL {
        let staging = Bundle.main.bundleIdentifier?.hasSuffix(".staging") == true
        return (FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: HOME + "/Library/Application Support"))
            .appendingPathComponent(staging ? "atalay-terminal/orbited (staging)" : "atalay-terminal/orbited")
    }
    nonisolated static func file(_ sha: String) -> URL { folder.appendingPathComponent("\(sha).mp4") }
    nonisolated static func posterFile(_ sha: String) -> URL { folder.appendingPathComponent("\(sha).png") }
    private static var indexURL: URL { folder.appendingPathComponent("index.json") }
    nonisolated static let maxBytes: Int64 = 200 * 1024 * 1024
    private static let maxPoster = 12_000_000
    private static let backoff: [Duration] = [.seconds(30), .seconds(120), .seconds(600)]
    nonisolated static func isSha(_ s: String) -> Bool { s.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil }

    /// season → what is kept (the newest version only). `poster`: its share image is next to it (`<sha>.png`).
    private struct Kept: Codable, Equatable { var sha: String; var version: Int; var bytes: Int64; var poster: Bool? }
    private var index: [String: Kept] = [:]

    private(set) var state: State = .none
    private var season = ""
    private var offer: Offer?
    private var runID = 0
    private var run: Task<Void, Never>?
    private var loader: Loader?
    private var retry: Task<Void, Never>?
    private var attempt = 0

    private init() {
        if let data = try? Data(contentsOf: Self.indexURL), let i = try? JSONDecoder().decode([String: Kept].self, from: data) {
            index = i.filter { Self.isSeason($0.key) && Self.isSha($0.value.sha) }
        }
        // What the index doesn't name (an older version, a part left by a quit mid-download, a file whose index write was
        // lost) goes; only `<sha>.mp4` / `<sha>.png` of a kept version and the index stay.
        let keep = Set(index.values.map(\.sha))
        let fm = FileManager.default
        for f in (try? fm.contentsOfDirectory(atPath: Self.folder.path)) ?? [] where f != "index.json" {
            let parts = f.split(separator: ".", maxSplits: 1).map(String.init)
            let kept = parts.count == 2 && ["mp4", "png"].contains(parts[1]) && keep.contains(parts[0])
            if !kept { try? fm.removeItem(at: Self.folder.appendingPathComponent(f)) }
        }
    }

    nonisolated static func isSeason(_ s: String) -> Bool { s.range(of: "^[A-Za-z0-9._-]{1,32}$", options: .regularExpression) != nil }

    // MARK: - The page's calls

    /// `sync`: the API's `video` exactly as it sent it (or nil). The answer is the state at once: ready (with `src`), downloading, none.
    func sync(season: String, video: [String: Any]?) async -> [String: Any] {
        guard Self.isSeason(season) else { return ["state": "none"] }
        guard let video else {
            forget(season)
            return ["state": "none"]
        }
        guard let o = Self.parse(video) else { return ["state": "failed", "error": "bad_video"] }
        if self.season != season { stopRun(); state = .none; self.season = season; attempt = 0 }
        offer = o

        if index[season]?.sha == o.sha, index[season]?.bytes == o.bytes {
            let check = await ensure(o.sha, size: o.bytes)
            // Another sync ran while the file was hashed (another season, another render): answer for what is there now.
            guard self.season == season, offer?.sha == o.sha, index[season]?.sha == o.sha else { return await sync(season: season, video: video) }
            switch check {
            case .ok:
                if index[season]?.version != o.version { index[season]?.version = o.version; saveIndex() }
                stopRun()
                state = .ready
                return json(.ready)
            case .busy: // the file couldn't be read this moment: neither ready nor judged
                break
            case .bad:
                try? FileManager.default.removeItem(at: Self.file(o.sha))
                try? FileManager.default.removeItem(at: Self.posterFile(o.sha))
                index[season] = nil
                saveIndex()
            }
        }
        // Not cached (or a newer sha): download. One already running for this sha keeps going (only its address is refreshed).
        if run != nil || retry != nil, runningSha == o.sha { return json(state) }
        stopRun()
        attempt = 0
        start(o)
        return json(state)
    }

    /// The file's check (size + SHA-256, off the main thread), once for two syncs that ask at the same time.
    private var hashing: [String: Task<OrbitedFiles.Check, Never>] = [:]
    private func ensure(_ sha: String, size: Int64) async -> OrbitedFiles.Check {
        if let t = hashing[sha] { return await t.value }
        let t = Task { await OrbitedFiles.shared.ensure(sha, size: size) }
        hashing[sha] = t
        let r = await t.value
        hashing[sha] = nil
        return r
    }

    /// `save`: the cached MP4 to ~/Downloads as `Orbited <season> - <name>.mp4`. { ok, path? }. The verified file kept for the
    /// season, also while a newer render downloads (the one being watched).
    func save() async -> [String: Any] {
        guard let kept = index[season], OrbitedFiles.shared.isOK(kept.sha) else { return ["ok": false] }
        let src = Self.file(kept.sha)
        let dest = Self.downloadTarget(season: season, ext: "mp4")
        return await Task.detached { Self.copyOut(dest) { try FileManager.default.copyItem(at: src, to: $0) } }.value
    }

    /// `savePoster`: the share image (PNG) kept next to the video, else fetched now from its presigned address (from the last
    /// sync), to ~/Downloads.
    func savePoster() async -> [String: Any] {
        let dest = Self.downloadTarget(season: season, ext: "png")
        if let kept = index[season], kept.poster == true, OrbitedFiles.shared.isOK(kept.sha) {
            let src = Self.posterFile(kept.sha)
            let r = await Task.detached { Self.copyOut(dest) { try FileManager.default.copyItem(at: src, to: $0) } }.value
            if r["ok"] as? Bool == true { return r }
        }
        guard let url = offer?.posterURL, Self.allowed(url), let data = await Self.fetchPoster(url) else { return ["ok": false] }
        return await Task.detached { Self.copyOut(dest) { try data.write(to: $0, options: .withoutOverwriting) } }.value
    }

    /// Writes with `write(url)` at the name, or `<stem> (2).<ext>` and on while the name is taken; never over a file.
    nonisolated private static func copyOut(_ dest: (dir: URL, url: URL, stem: String, ext: String), _ write: (URL) throws -> Void) -> [String: Any] {
        var url = dest.url
        for n in 2..<1000 {
            do { try write(url); return ["ok": true, "path": url.path] }
            catch let e as NSError where e.domain == NSCocoaErrorDomain && e.code == NSFileWriteFileExistsError {
                url = dest.dir.appendingPathComponent("\(dest.stem) (\(n)).\(dest.ext)")
            } catch { return ["ok": false] }
        }
        return ["ok": false]
    }

    /// `Orbited <season> - <name>.<ext>` in Downloads. The account's name keeps letters and digits of any script, space . _ -
    /// (no / \ : or control and direction characters), 40 at most; it always follows "Orbited <season> - ", so it can never
    /// start a hidden name or climb out of the folder.
    private static func downloadTarget(season: String, ext: String) -> (dir: URL, url: URL, stem: String, ext: String) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? URL(fileURLWithPath: NSHomeDirectory() + "/Downloads")
        var name = (Cloud.shared.state.hackerName ?? "").replacingOccurrences(of: "[^\\p{L}\\p{N}._ -]", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        if name.count > 40 { name = String(name.prefix(40)).trimmingCharacters(in: .whitespaces) }
        let yr = season.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "", options: .regularExpression)
        let stem = name.isEmpty ? "Orbited \(yr)" : "Orbited \(yr) - \(name)"
        return (dir, dir.appendingPathComponent("\(stem).\(ext)"), stem, ext)
    }

    // MARK: - State

    private var runningSha: String?

    private func json(_ s: State) -> [String: Any] {
        switch s {
        case .none: return ["state": "none"]
        case .downloading(let got, let total): return ["state": "downloading", "got": got, "total": total]
        case .failed(let why): return ["state": "failed", "error": why]
        case .ready:
            guard let o = offer, let kept = index[season] else { return ["state": "none"] }
            return ["state": "ready", "src": "orbited://video/\(kept.sha).mp4", "version": o.version]
        }
    }

    /// The page's `orbited` event, `{ season, state, … }` (the same shape as Windows' orbited.js).
    private func set(_ new: State) {
        guard new != state else { return }
        state = new
        emit(season, json(new))
    }

    private func emit(_ season: String, _ detail: [String: Any]) {
        var d = detail
        d["season"] = season
        let data = (try? JSONSerialization.data(withJSONObject: d)) ?? Data("{\"state\":\"none\"}".utf8)
        let js = "window.dispatchEvent(new CustomEvent('orbited',{detail:\(String(decoding: data, as: UTF8.self))}))"
        MainWindowController.shared?.mascotPageEval(js)
    }

    private func forget(_ season: String) {
        if self.season == season { stopRun(); offer = nil; set(.none); self.season = "" }
        if let kept = index.removeValue(forKey: season) {
            if !index.values.contains(where: { $0.sha == kept.sha }) { Self.remove(kept.sha) }
            saveIndex()
        }
    }

    /// A version's files go (and the scheme stops serving it at once).
    private static func remove(_ sha: String) {
        OrbitedFiles.shared.drop(sha)
        try? FileManager.default.removeItem(at: file(sha))
        try? FileManager.default.removeItem(at: posterFile(sha))
    }

    private func saveIndex() {
        try? FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true)
        if let d = try? JSONEncoder().encode(index) { try? d.write(to: Self.indexURL, options: .atomic) }
    }

    private func stopRun() {
        runID += 1
        run?.cancel(); loader?.cancel(); retry?.cancel()
        run = nil; loader = nil; retry = nil; runningSha = nil
    }

    // MARK: - Download

    private static func parse(_ v: [String: Any]) -> Offer? {
        guard let version = (v["version"] as? NSNumber)?.intValue,
              let sha = (v["sha256"] as? String)?.lowercased(), isSha(sha),
              let bytes = (v["bytes"] as? NSNumber)?.int64Value, bytes > 0, bytes <= maxBytes,
              let s = v["url"] as? String, let url = URL(string: s), allowed(url) else { return nil }
        let poster = (v["posterUrl"] as? String).flatMap { URL(string: $0) }.flatMap { allowed($0) ? $0 : nil }
        return Offer(version: version, url: url, sha: sha, bytes: bytes, posterURL: poster)
    }

    /// Our files bucket only (orbiterm-files, eu-central-1; prod and staging share it) under `/orbited/`, https without a user or
    /// port (presigned query strings are fine). A staging build also takes plain http to this Mac.
    nonisolated static func allowed(_ url: URL) -> Bool {
        guard url.user == nil, url.password == nil, let host = url.host?.lowercased() else { return false }
        if url.scheme == "https", url.port == nil || url.port == 443 {
            let segments = url.path.split(separator: "/", omittingEmptySubsequences: true)
            return host == "orbiterm-files.s3.eu-central-1.amazonaws.com" && url.path.hasPrefix("/orbited/")
                && !url.path.contains("\\") && !segments.contains("..") && !segments.contains(".")
        }
        guard Bundle.main.bundleIdentifier?.hasSuffix(".staging") == true else { return false }
        return url.scheme == "http" && ["127.0.0.1", "localhost"].contains(host)
    }

    private func start(_ o: Offer) {
        runID += 1
        let id = runID
        runningSha = o.sha
        set(.downloading(got: 0, total: o.bytes))
        run = Task { [weak self] in await self?.fetchVideo(id, o) }
    }

    private func fetchVideo(_ id: Int, _ first: Offer) async {
        let dir = Self.folder
        do { try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) } catch { return fail(id, "disk") }
        // The address may have been refreshed by a later sync (the presigned one lasts an hour).
        let o = offer?.sha == first.sha ? offer! : first
        let part = dir.appendingPathComponent("\(o.sha)-\(UUID().uuidString).part")
        let l = Loader(total: o.bytes) { [weak self] got in
            Task { @MainActor in
                guard let self, id == self.runID, case .downloading = self.state else { return }
                self.set(.downloading(got: got, total: o.bytes))
            }
        }
        loader = l
        let error = await l.download(o.url, to: part)
        if loader === l { loader = nil }
        guard id == runID else { try? FileManager.default.removeItem(at: part); return }
        if let error { try? FileManager.default.removeItem(at: part); return fail(id, error) }
        let ok = await Task.detached { OrbitedFiles.check(part, size: o.bytes, sha: o.sha) == .ok }.value
        guard id == runID else { try? FileManager.default.removeItem(at: part); return }
        guard ok else { try? FileManager.default.removeItem(at: part); return fail(id, "checksum") }
        let dest = Self.file(o.sha)
        do {
            if FileManager.default.fileExists(atPath: dest.path) { try FileManager.default.removeItem(at: dest) }
            try FileManager.default.moveItem(at: part, to: dest)
        } catch { try? FileManager.default.removeItem(at: part); return fail(id, "disk") }
        // Only the newest version per season stays.
        let old = index[season]
        index[season] = Kept(sha: o.sha, version: o.version, bytes: o.bytes, poster: false)
        if let old, old.sha != o.sha, !index.values.contains(where: { $0.sha == old.sha }) { Self.remove(old.sha) }
        saveIndex()
        OrbitedFiles.shared.mark(o.sha, size: o.bytes)
        run = nil; runningSha = nil; attempt = 0
        set(.ready)
        // The share image, best effort, kept next to it (its presigned address lasts an hour; "Save image" may come days later).
        if let p = o.posterURL, let data = await Self.fetchPoster(p) {
            let season = self.season, dest = Self.posterFile(o.sha)
            guard index[season]?.sha == o.sha, await Task.detached(operation: { (try? data.write(to: dest, options: .atomic)) != nil }).value,
                  index[season]?.sha == o.sha else { return }
            index[season]?.poster = true
            saveIndex()
        }
    }

    /// The share image: a PNG of at most `maxPoster` bytes from an allowed address; nil otherwise.
    nonisolated private static func fetchPoster(_ url: URL) async -> Data? {
        guard allowed(url), let data = await fetch(url, cap: maxPoster), data.count > 8,
              [UInt8](data.prefix(4)) == [0x89, 0x50, 0x4E, 0x47] else { return nil }
        return data
    }

    /// Failed: the page is told, and the download is tried again after 30 s, 2 min, 10 min while the app runs.
    private func fail(_ id: Int, _ why: String) {
        guard id == runID else { return }
        run = nil
        set(.failed(why))
        guard attempt < Self.backoff.count, let o = offer else { runningSha = nil; return }
        let wait = Self.backoff[attempt]
        attempt += 1
        runningSha = o.sha
        retry = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard let self, !Task.isCancelled, id == self.runID, let cur = self.offer else { return }
            self.retry = nil
            self.runID += 1
            let next = self.runID
            self.set(.downloading(got: 0, total: cur.bytes))
            self.run = Task { [weak self] in await self?.fetchVideo(next, cur) }
        }
    }

    /// A small file (the poster), capped as it arrives; nil on any failure.
    nonisolated private static func fetch(_ url: URL, cap: Int) async -> Data? {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 15
        cfg.timeoutIntervalForResource = 30
        let session = URLSession(configuration: cfg, delegate: Guard(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        var req = URLRequest(url: url, timeoutInterval: 15)
        if url.scheme == "http" { AccessKey.add(&req) }
        do {
            let (bytes, response) = try await session.bytes(for: req)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200, http.expectedContentLength <= Int64(cap) else { return nil }
            var data = Data()
            for try await b in bytes {
                data.append(b)
                if data.count > cap { return nil }
            }
            return data
        } catch { return nil }
    }

    /// A redirect that leaves the allowlist is refused.
    private final class Guard: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(request.url.map { OrbitedVideo.allowed($0) } == true ? request : nil)
        }
    }

    private final class Loader: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
        private let progress: @Sendable (Int64) -> Void
        private let total: Int64
        private var session: URLSession?
        private var task: URLSessionDownloadTask?
        private var done: CheckedContinuation<String?, Never>?
        private var dest: URL?
        private var failure: String?
        private var lastReport = Date.distantPast
        private let lock = NSLock()

        init(total: Int64, progress: @escaping @Sendable (Int64) -> Void) {
            self.total = total
            self.progress = progress
        }

        func download(_ url: URL, to dest: URL) async -> String? {
            await withCheckedContinuation { (c: CheckedContinuation<String?, Never>) in
                lock.lock()
                self.dest = dest
                self.done = c
                let cfg = URLSessionConfiguration.ephemeral
                cfg.urlCache = nil
                cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
                cfg.timeoutIntervalForRequest = 30
                let s = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
                var req = URLRequest(url: url, timeoutInterval: 30)
                if url.scheme == "http" { AccessKey.add(&req) } // only a local test server; S3 gets a plain request
                let t = s.downloadTask(with: req)
                session = s
                task = t
                lock.unlock()
                t.resume()
            }
        }

        func cancel() {
            lock.lock(); let t = task; lock.unlock()
            t?.cancel()
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(request.url.map { OrbitedVideo.allowed($0) } == true ? request : nil)
        }

        func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                        totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
            // More than the API said it would be (or the cap): stop.
            if totalBytesWritten > total || totalBytesWritten > OrbitedVideo.maxBytes {
                setFailure("size")
                downloadTask.cancel()
                return
            }
            let now = Date()
            lock.lock()
            let due = now.timeIntervalSince(lastReport) >= 0.25 // at most 4 a second
            if due { lastReport = now }
            lock.unlock()
            if due { progress(totalBytesWritten) }
        }

        func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
            let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
            lock.lock(); let d = dest; lock.unlock()
            guard status == 200, let d else { setFailure("http \(status)"); return }
            do { try FileManager.default.moveItem(at: location, to: d) } catch { setFailure("disk") }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            lock.lock()
            if let error, failure == nil { failure = (error as NSError).code == NSURLErrorCancelled ? "cancelled" : "network" }
            let c = done, f = failure
            done = nil
            lock.unlock()
            session.finishTasksAndInvalidate()
            c?.resume(returning: f)
        }

        private func setFailure(_ why: String) {
            lock.lock(); if failure == nil { failure = why }; lock.unlock()
        }
    }
}

/// Which cached files are verified this launch (size + SHA-256, hashed once, off the main thread). Thread-safe: the scheme
/// handler reads it too.
final class OrbitedFiles: @unchecked Sendable {
    static let shared = OrbitedFiles()
    enum Check: Sendable { case ok, bad, busy }
    private let lock = NSLock()
    private var ok: [String: Int64] = [:]

    func isOK(_ sha: String) -> Bool { lock.lock(); defer { lock.unlock() }; return ok[sha] != nil }
    func size(_ sha: String) -> Int64? { lock.lock(); defer { lock.unlock() }; return ok[sha] }
    func mark(_ sha: String, size: Int64) { lock.lock(); ok[sha] = size; lock.unlock() }
    func drop(_ sha: String) { lock.lock(); ok[sha] = nil; lock.unlock() }

    func ensure(_ sha: String, size: Int64) async -> Check {
        if isOK(sha) { return .ok }
        let r = await Task.detached { Self.check(OrbitedVideo.file(sha), size: size, sha: sha) }.value
        if r == .ok { mark(sha, size: size) }
        return r
    }

    /// `bad`: gone, wrong size or hash. `busy`: a transient read error says nothing about the file.
    static func check(_ file: URL, size: Int64, sha: String) -> Check {
        func fromError(_ e: Error) -> Check {
            let ns = e as NSError
            let gone = (ns.domain == NSCocoaErrorDomain && [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(ns.code))
                || (ns.domain == NSPOSIXErrorDomain && ns.code == Int(ENOENT))
            return gone ? .bad : .busy
        }
        let n: Int64
        do {
            guard let v = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value else { return .busy }
            n = v
        } catch { return fromError(error) }
        guard n == size else { return .bad }
        let h: FileHandle
        do { h = try FileHandle(forReadingFrom: file) } catch { return fromError(error) }
        defer { try? h.close() }
        var hasher = SHA256()
        do {
            while let chunk = try h.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        } catch { return .busy }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined() == sha ? .ok : .bad
    }
}

/// `orbited://video/<sha>.mp4`: the verified cached MP4, WITH HTTP Range (206, Content-Range, Accept-Ranges): WebKit's media
/// stack needs it to play MP4 (it asks `bytes=0-1` first, then open-ended ranges it cancels once it has what it needs).
/// Registered on the dashboard web view's configuration only; anything else is a 404. A file that isn't verified this launch
/// is never served. The file is read off the main thread in 1 MB pieces, each handed to WebKit on the main thread (the next
/// piece is read only after it, so memory stays at one piece); `stop` takes the task out of `live`, and nothing is sent to a
/// stopped task (WebKit raises an exception for one).
final class OrbitedSchemeHandler: NSObject, WKURLSchemeHandler {
    private static let piece = 1 << 20
    private let queue = DispatchQueue(label: "orbited.scheme", qos: .userInitiated, attributes: .concurrent)
    /// The tasks being answered (main thread only). A task stays alive while its reader holds it, so its identifier can't be
    /// reused by another task meanwhile.
    private var live = Set<ObjectIdentifier>()

    private final class Box: @unchecked Sendable { let task: WKURLSchemeTask; init(_ t: WKURLSchemeTask) { task = t } }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return task.didFailWithError(URLError(.badURL)) }
        let base = ["Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", "Accept-Ranges": "bytes"]
        func reply(_ code: Int, _ extra: [String: String] = [:]) {
            guard let r = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: base.merging(extra) { _, b in b }) else {
                return task.didFailWithError(URLError(.badServerResponse))
            }
            task.didReceive(r)
            task.didFinish()
        }
        let name = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
        guard url.scheme == "orbited", url.host == "video", name.hasSuffix(".mp4") else { return reply(404) }
        let sha = String(name.dropLast(4))
        guard OrbitedVideo.isSha(sha), let total = OrbitedFiles.shared.size(sha), total > 0,
              let h = try? FileHandle(forReadingFrom: OrbitedVideo.file(sha)) else { return reply(404) }

        var lo: Int64 = 0, hi = total - 1
        var partial = false
        if let range = task.request.value(forHTTPHeaderField: "Range") {
            guard let (a, b) = Self.parse(range, total: total) else {
                try? h.close()
                return reply(416, ["Content-Range": "bytes */\(total)"])
            }
            lo = a; hi = b; partial = true
        }
        let len = hi - lo + 1
        var head = ["Content-Type": "video/mp4", "Content-Length": String(len)]
        if partial { head["Content-Range"] = "bytes \(lo)-\(hi)/\(total)" }
        guard let r = HTTPURLResponse(url: url, statusCode: partial ? 206 : 200, httpVersion: "HTTP/1.1", headerFields: base.merging(head) { _, b in b }) else {
            try? h.close()
            return task.didFailWithError(URLError(.badServerResponse))
        }
        let id = ObjectIdentifier(task)
        live.insert(id)
        task.didReceive(r)
        let box = Box(task)
        queue.async { [weak self] in
            defer { try? h.close() }
            // On the main thread: is the task still wanted? Then `body` runs with it there; false = stopped or gone.
            func onMain(_ body: @escaping (WKURLSchemeTask) -> Void) -> Bool {
                DispatchQueue.main.sync {
                    MainActor.assumeIsolated {
                        guard let self, self.live.contains(id) else { return false }
                        body(box.task)
                        return true
                    }
                }
            }
            var left = len
            do {
                try h.seek(toOffset: UInt64(lo))
                while left > 0 {
                    let n = Int(min(Int64(Self.piece), left))
                    guard let chunk = try h.read(upToCount: n), !chunk.isEmpty else { throw URLError(.cannotOpenFile) }
                    left -= Int64(chunk.count)
                    guard onMain({ $0.didReceive(chunk) }) else { return }
                }
            } catch {
                // The file shrank or went (removed while it played): the reply can't be finished as promised.
                _ = onMain { task in self?.live.remove(id); task.didFailWithError(URLError(.cannotOpenFile)) }
                return
            }
            _ = onMain { task in self?.live.remove(id); task.didFinish() }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        live.remove(ObjectIdentifier(urlSchemeTask))
    }

    /// `bytes=a-b`, `bytes=a-`, `bytes=-n` (the last n bytes); one range only. nil = not satisfiable.
    static func parse(_ header: String, total: Int64) -> (Int64, Int64)? {
        let h = header.trimmingCharacters(in: .whitespaces).lowercased()
        guard h.hasPrefix("bytes="), !h.contains(",") else { return nil }
        let parts = h.dropFirst(6).split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).map { String($0).trimmingCharacters(in: .whitespaces) }
        guard parts.count == 2 else { return nil }
        if parts[0].isEmpty {
            guard let n = Int64(parts[1]), n > 0 else { return nil }
            return (max(0, total - n), total - 1)
        }
        guard let a = Int64(parts[0]), a >= 0, a < total else { return nil }
        if parts[1].isEmpty { return (a, total - 1) }
        guard let b = Int64(parts[1]), b >= a else { return nil }
        return (a, min(b, total - 1))
    }
}
