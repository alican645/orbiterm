// ApprovalPrompt's checks: the screens of tests/approval/fixtures (real ones, see ApprovalPrompt.swift) and made-up ones it
// must refuse. Run: tests/approval/run.sh
import Foundation

var failed = 0
func check(_ ok: Bool, _ what: String, line: Int = #line) {
    if ok { print("ok   \(what)") } else { failed += 1; print("FAIL \(what) (line \(line))") }
}
let dir = URL(fileURLWithPath: CommandLine.arguments[1])
func fixture(_ name: String) -> String { try! String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8) }
typealias O = ApprovalPrompt.Option

// Claude Code: a Bash command. Offered: 1 Yes, 4 No; never 2 (always allow) or 3 (switch to auto mode).
let bash = ApprovalPrompt.parse(fixture("claude-2.1.337-bash.txt"), kind: "claude")
check(bash?.question == "Do you want to proceed?", "claude bash: question")
check(bash?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 4, label: "No", key: "4")], "claude bash: only Yes (1) and No (4)")
check(bash?.detail == ["Bash command", "Create empty file probe-bash.txt", "touch probe-bash.txt"], "claude bash: detail")
check(bash.map { !$0.above.contains("Do you want") && !$0.above.contains("auto mode") } == true, "claude bash: above leaves the menu out")
check(ApprovalPrompt.parse(fixture("claude-2.1.337-bash.txt"), kind: "codex") == nil, "claude's menu read as codex: nil")

// Claude Code: a new file. Option 2 switches to accept edits ("auto-approve"): never offered.
let write = ApprovalPrompt.parse(fixture("claude-2.1.337-write.txt"), kind: "claude")
check(write?.question == "Do you want to create probe-write.txt?", "claude write: question")
check(write?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 3, label: "No", key: "3")], "claude write: only Yes (1) and No (3)")
check(write?.detail.first == "Create file", "claude write: detail")
check(write.map { !$0.above.lowercased().contains("auto-approve") } == true, "claude write: an option's words aren't above")
check(write?.fingerprint != bash?.fingerprint, "different menus, different fingerprints")
check(ApprovalPrompt.parse(fixture("claude-2.1.337-write.txt"), kind: "claude")?.fingerprint == write?.fingerprint, "same menu, same fingerprint")

// The same at 112 columns (the app's chat view): option 2 wraps, its "(shift+tab)" on the next line.
let write112 = ApprovalPrompt.parse(fixture("claude-2.1.337-write-112.txt"), kind: "claude")
check(write112?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 3, label: "No", key: "3")], "claude write, 112 columns: the wrapped option 2 read and left out")

// After the answer: no menu.
check(ApprovalPrompt.parse(fixture("claude-2.1.337-after-no.txt"), kind: "claude") == nil, "claude after No: nil")

// Codex: a command and an edit. Offered: y and Esc; never p / a (don't ask again).
for name in ["codex-0.174.0-exec.txt", "codex-0.174.0-exec-2.txt"] {
    let p = ApprovalPrompt.parse(fixture(name), kind: "codex")
    check(p?.question == "Would you like to run the following command?", "\(name): question")
    check(p?.options == [O(n: 1, label: "Yes", key: "y"), O(n: 3, label: "No", key: "\u{1b}")], "\(name): only Yes (y) and No (Esc)")
    check(p?.detail.last?.hasPrefix("$ touch probe-codex") == true && p?.detail.first == "Environment: local", "\(name): detail")
}
let exec1 = ApprovalPrompt.parse(fixture("codex-0.174.0-exec.txt"), kind: "codex")
let exec2 = ApprovalPrompt.parse(fixture("codex-0.174.0-exec-2.txt"), kind: "codex")
check(exec1?.fingerprint != exec2?.fingerprint, "codex: another command, another fingerprint")
let edit = ApprovalPrompt.parse(fixture("codex-0.174.0-edit.txt"), kind: "codex")
check(edit?.question == "Would you like to make the following edits?", "codex edit: question")
check(edit?.options.map(\.key) == ["y", "\u{1b}"], "codex edit: only y and Esc")
check(ApprovalPrompt.parse(fixture("codex-0.174.0-exec.txt"), kind: "claude") == nil, "codex's menu read as claude: nil")
check(ApprovalPrompt.parse(fixture("codex-0.174.0-exec.txt"), kind: "cursor") == nil, "a tool not checked by hand: nil")

// Antigravity: a command, a new file, an edit, in its default mode. Offered: the digits of Yes and No; never 2 or 3 of
// the command's (always allow, in this conversation or in settings.json).
for name in ["agy-1.5.23-shell.txt", "agy-1.5.23-shell-2.txt"] {
    let p = ApprovalPrompt.parse(fixture(name), kind: "agy")
    check(p?.question == "Run this command?", "\(name): question")
    check(p?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 4, label: "No", key: "4")], "\(name): only Yes (1) and No (4)")
    check(p?.detail == ["Requesting permission for:", "touch probe-agy-shell.txt"], "\(name): detail")
    check(p.map { !$0.above.contains("Run this command") } == true, "\(name): above leaves the menu out")
}
let agyWrite = ApprovalPrompt.parse(fixture("agy-1.5.23-write.txt"), kind: "agy")
check(agyWrite?.question == "Allow creation of this file?", "agy write: question")
check(agyWrite?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 2, label: "No", key: "2")], "agy write: Yes (1) and No (2)")
check(agyWrite?.detail.last == "1  +  hi", "agy write: detail")
let agyEdit = ApprovalPrompt.parse(fixture("agy-1.5.23-edit.txt"), kind: "agy")
check(agyEdit?.question == "Accept this file edit?", "agy edit: question")
check(agyEdit?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 2, label: "No", key: "2")], "agy edit: Yes (1) and No (2)")
check(agyEdit.map { !$0.detail.contains { $0.hasPrefix("shift+tab") } && !$0.above.contains("shift+tab") } == true,
      "agy edit: its auto-approve hint is neither detail nor above")
check(ApprovalPrompt.parse(fixture("agy-1.5.23-after-no.txt"), kind: "agy") == nil, "agy after No: nil")
check(ApprovalPrompt.parse(fixture("agy-1.5.23-shell.txt"), kind: "claude") == nil, "agy's menu read as claude: nil")
let agyBase = fixture("agy-1.5.23-shell.txt")
check(ApprovalPrompt.parse(agyBase.replacingOccurrences(of: "Run this command?", with: "Run these commands?"), kind: "agy") == nil,
      "agy: a question not checked by hand: nil")
check(ApprovalPrompt.parse(agyBase.replacingOccurrences(of: "  ↑/↓ Navigate", with: "  Navigate"), kind: "agy") == nil, "agy: no hint line: nil")
check(ApprovalPrompt.parse(agyBase.replacingOccurrences(of: "> 1. Yes, run command", with: "> 1. Yes, run all commands"), kind: "agy")?
      .options.map(\.n) == [4], "agy: a Yes not on the list isn't offered")

// Gemini CLI: a command and a file write, untrusted and trusted folder. Offered: 1 (Allow once) and Esc (No, suggest
// changes); never "Allow for this session" or "Modify with external editor".
for name in ["gemini-0.68.0-shell-untrusted.txt", "gemini-0.68.0-shell-untrusted-2.txt", "gemini-0.68.0-shell.txt"] {
    let p = ApprovalPrompt.parse(fixture(name), kind: "gemini")
    check(p?.question == "Allow execution of [Shell]?", "\(name): question")
    check(p?.options.map(\.label) == ["Yes", "No"] && p?.options.map(\.key) == ["1", "\u{1b}"], "\(name): only Yes (1) and No (Esc)")
    check(p?.detail == ["Shell  touch probe-gemini-shell.txt", "touch probe-gemini-shell.txt"], "\(name): detail")
    check(p.map { !$0.above.contains("Allow execution") } == true, "\(name): above leaves the menu out")
    check(ApprovalPrompt.geminiWaiting(fixture(name)) == "Allow execution of [Shell]?", "\(name): waiting")
}
check(ApprovalPrompt.parse(fixture("gemini-0.68.0-shell.txt"), kind: "gemini")?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 3, label: "No", key: "\u{1b}")],
      "gemini trusted: Allow for this session (2) left out")
let gWrite = ApprovalPrompt.parse(fixture("gemini-0.68.0-write-untrusted.txt"), kind: "gemini")
check(gWrite?.question == "Apply this change?", "gemini write: question")
check(gWrite?.options == [O(n: 1, label: "Yes", key: "1"), O(n: 3, label: "No", key: "\u{1b}")], "gemini write: external editor (2) left out")
check(gWrite?.detail == ["WriteFile  Writing to probe-gemini-write.txt", "1 hi"], "gemini write: detail")
check(ApprovalPrompt.parse(fixture("gemini-0.68.0-after-no.txt"), kind: "gemini") == nil, "gemini after No: nil")
check(ApprovalPrompt.geminiWaiting(fixture("gemini-0.68.0-after-no.txt")) == nil, "gemini after No: not waiting")
check(ApprovalPrompt.parse(fixture("gemini-0.68.0-shell.txt"), kind: "claude") == nil, "gemini's menu read as claude: nil")
check(ApprovalPrompt.parse(fixture("claude-2.1.337-bash.txt"), kind: "gemini") == nil, "claude's menu read as gemini: nil")
let gBase = fixture("gemini-0.68.0-shell-untrusted.txt")
check(ApprovalPrompt.parse(gBase + "\n✦ Done.\n", kind: "gemini") == nil, "gemini: a dialog left above newer output: nil")
check(ApprovalPrompt.parse(gBase.replacingOccurrences(of: "? Shell  touch", with: "? WebFetch  touch"), kind: "gemini") == nil,
      "gemini: a tool not checked by hand: nil")
check(ApprovalPrompt.parse(gBase.replacingOccurrences(of: "● 1. Allow once     ", with: "● 1. Allow always   "), kind: "gemini")?
      .options.map(\.label) == ["No"], "gemini: an always-allow in place of Allow once isn't offered")
check(ApprovalPrompt.parse(gBase.replacingOccurrences(of: "Allow execution of [Shell]?", with: "Allow execution of [Shell] "), kind: "gemini") == nil,
      "gemini: no question: nil")
check(ApprovalPrompt.parse(fixture("codex-0.174.0-exec.txt"), kind: "cursor") == nil, "cursor (not checked by hand): nil")

// Made up: what it must refuse.
let base = fixture("claude-2.1.337-bash.txt")
func swap(_ a: String, _ b: String) -> String { base.replacingOccurrences(of: a, with: b) }
check(ApprovalPrompt.parse(base + "\n⏺ Bash(touch probe-bash.txt)\n  ⎿  done\n", kind: "claude") == nil, "a menu left above newer output: nil")
check(ApprovalPrompt.parse(swap(" Esc to cancel", " Press any key"), kind: "claude") == nil, "another footer: nil")
check(ApprovalPrompt.parse(swap("   3. Yes, and switch", "   5. Yes, and switch"), kind: "claude") == nil, "numbers out of order: nil")
let wrapped = ApprovalPrompt.parse(swap("   2. Yes, and always allow access to /Users/dev/probe-claude from this project",
                                       "   2. Yes, and always allow access to /Users/dev/probe-claude from\n      this project"), kind: "claude")
check(wrapped?.options == bash?.options, "a wrapped option is read whole (and still not offered)")
check(wrapped?.fingerprint != bash?.fingerprint, "a wrapped menu has its own fingerprint")
let wrappedYes = ApprovalPrompt.parse(swap(" ❯ 1. Yes\n", " ❯ 1. Yes,\n      and always allow\n"), kind: "claude")
check(wrappedYes?.options.map(\.n) == [4], "Yes wrapped into an always-allow isn't offered")
check(ApprovalPrompt.parse(swap(" Do you want to proceed?\n", " Do you want to proceed?\n      stray indented line\n"), kind: "claude") == nil,
      "an indented line no option owns: nil")
check(ApprovalPrompt.parse(swap(" Do you want to proceed?", " Proceed now"), kind: "claude") == nil, "no question: nil")
let onlyUnsafe = swap(" ❯ 1. Yes\n", " ❯ 1. Yes, always\n").replacingOccurrences(of: "   4. No\n", with: "   4. No, and don't ask again\n")
check(ApprovalPrompt.parse(onlyUnsafe, kind: "claude") == nil, "nothing safe to offer: nil")
check(ApprovalPrompt.parse(swap("   4. No", "   4. Yes, proceed"), kind: "claude")?.options.map(\.n) == [1], "a label not on the list isn't offered")
let codexSwap = fixture("codex-0.174.0-exec.txt").replacingOccurrences(of: "1. Yes, proceed (y)", with: "1. Yes, proceed (a)")
check(ApprovalPrompt.parse(codexSwap, kind: "codex")?.options.map(\.label) == ["No"], "codex: Yes with an unexpected key isn't offered")
let trust = """
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Accessing workspace:
 Quick safety check: Is this a project you created or one you trust?
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel
"""
check(ApprovalPrompt.parse(trust, kind: "claude") == nil, "claude's folder trust dialog: nil")
check(ApprovalPrompt.parse("", kind: "claude") == nil, "an empty screen: nil")

print(failed == 0 ? "all passed" : "\(failed) failed")
exit(failed == 0 ? 0 : 1)
