import CryptoKit
import Foundation

/// An approval menu at the bottom of an AI session's screen (Claude Code's or Codex's), read for the web remote control
/// (RemoteControl.swift): what it asks, the options a browser may pick, and the key each one takes. Only a menu in the
/// exact form checked by hand is read; anything else (another tool, another layout) is nil, and then the browser gets no
/// buttons. An option too long for the terminal wraps onto lines indented under its label: they're read as its rest.
///
/// Checked by hand on 2026-12-05, in a real pty with SwiftTerm's terminal (as the app's chat views), screens in
/// tests/approval/fixtures:
///   Claude Code 2.1.337  footer "Esc to cancel · …", options "N. label", the question "Do you want to …?" right above.
///                        The digit alone picks and confirms: 1 (Yes) ran the Bash command, 3 (No) refused the write.
///   Codex 0.174.0        footer "Press enter to confirm or esc to cancel", options "N. label (key)", the question
///                        "Would you like to …?" above its details. "y" ran the command and applied the edit; Esc refused.
/// Only Yes and No are ever offered, never an option that keeps a permission ("always allow", "don't ask again"), switches
/// a mode ("auto mode", "accept edits") or that a later version adds: a list of what's allowed, not of what isn't.
struct ApprovalPrompt: Equatable {
    struct Option: Equatable {
        let n: Int
        let label: String
        /// What to type into the session to pick it.
        let key: String
    }

    let question: String
    /// The lines that say what's asked (the command, the file), as on the screen.
    let detail: [String]
    let options: [Option]
    /// The whole menu (every option, offered or not, the question, the details): the same menu, the same value.
    let fingerprint: String
    /// The screen above the menu. The bypass check reads the screen's last lines, and an option's words ("auto-approve
    /// file edits") aren't the session's mode.
    let above: String

    private static let deny = ["always", "don't ask", "dont ask", "do not ask", "bypass", "auto", "accept edits", "allow all",
                               "remember", "session", "permanent", "trust"]

    static func parse(_ screen: String, kind: String) -> ApprovalPrompt? {
        let blank = CharacterSet.whitespaces.union(.init(charactersIn: "\u{a0}"))
        var lines = screen.components(separatedBy: "\n").map { $0.trimmingCharacters(in: blank) }
        while let l = lines.last, l.isEmpty { lines.removeLast() }
        // How far each line is indented (a wrapped option's rest is, deeper than any option's number).
        let indent = screen.components(separatedBy: "\n").prefix(lines.count).map { $0.prefix(while: { $0 == " " || $0 == "\u{a0}" }).count }
        guard let footer = lines.last else { return nil }
        let menu: (marker: Character, question: String, footer: (String) -> Bool)
        switch kind {
        case "claude": menu = ("❯", "Do you want to ", { $0.hasPrefix("Esc to cancel") })
        case "codex": menu = ("›", "Would you like to ", { $0 == "Press enter to confirm or esc to cancel" })
        default: return nil
        }
        guard menu.footer(footer) else { return nil }

        // The options, bottom up, from just above the footer (at most one empty line between).
        var i = lines.count - 2
        if i >= 0, lines[i].isEmpty { i -= 1 }
        var raw: [(n: Int, label: String, line: String)] = []
        var rest: [String] = [] // lines under an option not reached yet: its wrapped rest
        while i >= 0 {
            if let o = option(lines[i], marker: menu.marker) {
                let tail = rest.joined(separator: " ")
                raw.insert((o.n, tail.isEmpty ? o.label : o.label + " " + tail, ([lines[i]] + rest).joined(separator: "\n")), at: 0)
                rest = []
            } else if !lines[i].isEmpty, indent[i] >= 5, raw.count + rest.count < 30 {
                rest.insert(lines[i], at: 0)
            } else {
                break
            }
            i -= 1
        }
        guard rest.isEmpty, !raw.isEmpty, raw.count <= 9, raw.map(\.n) == Array(1 ... raw.count) else { return nil }

        // The question: right above for Claude; above its details (Environment, Reason, the command) for Codex.
        var q = i
        if kind == "codex" {
            while q >= 0, q > i - 16, !lines[q].hasPrefix(menu.question) { q -= 1 }
        }
        guard q >= 0, q > i - 16, lines[q].hasPrefix(menu.question), lines[q].hasSuffix("?") else { return nil }

        var detail: [String] = []
        var top = q
        if kind == "codex" {
            detail = q < i ? lines[(q + 1) ... i].filter { !$0.isEmpty } : []
        } else {
            // Claude's dialog starts at a rule of ─ across; ╌ rules frame the command or the file inside it.
            var r = q - 1
            while r >= 0, r > q - 40, !isRule(lines[r], "─") { r -= 1 }
            guard r >= 0, isRule(lines[r], "─") else { return nil }
            top = r
            detail = lines[(r + 1) ..< q].filter { !$0.isEmpty && !isRule($0, "╌") }
        }

        var options: [Option] = []
        for o in raw {
            let low = o.label.lowercased()
            guard !deny.contains(where: { low.contains($0) }) else { continue }
            switch kind {
            case "claude":
                if o.label == "Yes" || o.label == "No" || o.label.hasPrefix("No, and tell Claude what to do differently") {
                    options.append(Option(n: o.n, label: o.label.hasPrefix("No") ? "No" : "Yes", key: String(o.n)))
                }
            default:
                guard let k = shortcut(o.label) else { continue }
                if k.label == "Yes, proceed", k.key == "y" { options.append(Option(n: o.n, label: "Yes", key: "y")) }
                if k.label.hasPrefix("No, and tell Codex what to do differently"), k.key == "esc" {
                    options.append(Option(n: o.n, label: "No", key: "\u{1b}"))
                }
            }
        }
        guard !options.isEmpty else { return nil }

        let whole = ([lines[q]] + detail + raw.map(\.line)).joined(separator: "\n")
        let fp = SHA256.hash(data: Data(whole.utf8)).map { String(format: "%02x", $0) }.joined()
        return ApprovalPrompt(question: lines[q], detail: Array(detail.prefix(12)), options: options, fingerprint: fp,
                              above: lines[..<top].joined(separator: "\n"))
    }

    /// "❯ 2. Yes, and …" or "3. No": the number and the label.
    private static func option(_ line: String, marker: Character) -> (n: Int, label: String)? {
        var l = Substring(line)
        if l.first == marker { l = l.dropFirst().drop(while: { $0 == " " }) }
        guard let d = l.first, let n = d.wholeNumberValue, d.isASCII, l.dropFirst().hasPrefix(". ") else { return nil }
        let label = l.dropFirst(3).trimmingCharacters(in: .whitespaces)
        return label.isEmpty ? nil : (n, label)
    }

    /// Codex's "Yes, proceed (y)": the label and its key.
    private static func shortcut(_ label: String) -> (label: String, key: String)? {
        guard label.hasSuffix(")"), let open = label.lastIndex(of: "(") else { return nil }
        let key = String(label[label.index(after: open) ..< label.index(before: label.endIndex)])
        guard !key.isEmpty, key.count <= 5, key.allSatisfy({ $0.isASCII && $0.isLowercase }) else { return nil }
        return (label[..<open].trimmingCharacters(in: .whitespaces), key)
    }

    private static func isRule(_ line: String, _ ch: Character) -> Bool { line.count >= 20 && line.allSatisfy { $0 == ch } }
}
