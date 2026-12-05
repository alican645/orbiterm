// RemoteScreen's checks: rows drawn with their colours, masked lines drawn plain, frames that redraw only what changed.
// Run: tests/remotescreen/run.sh
import Foundation

var failed = 0
func check(_ ok: Bool, _ what: String, line: Int = #line) {
    if ok { print("ok   \(what)") } else { failed += 1; print("FAIL \(what) (line \(line))") }
}
typealias C = RemoteScreen.Cell
func row(_ s: String, sgr: String = "", wrapped: Bool = false) -> RemoteScreen.Row {
    RemoteScreen.Row(wrapped: wrapped, cells: s.map { C(text: String($0), width: 1, sgr: sgr) })
}
let mask = { (s: String) in s.replacingOccurrences(of: "SECRET123", with: "‹•••›") }
let none = { (s: String) in s }
let esc = "\u{1b}"

// Colours: a change of SGR opens a run, the line ends reset; trailing default blanks go.
var r = row("ab  ")
r.cells[1].sgr = "1;31"
check(RemoteScreen.lines([r], cols: 4, mask: none) == ["a\(esc)[0;1;31mb\(esc)[0m"], "colour runs, trailing blanks trimmed")
check(RemoteScreen.lines([r], cols: 4, plain: true, mask: none) == ["ab"], "plain: no colours")

// A wide character's second half isn't drawn twice; an unwritten cell is a space.
let wide = RemoteScreen.Row(wrapped: false, cells: [C(text: "界", width: 2, sgr: ""), C(text: "", width: 0, sgr: ""), C(text: "", width: 1, sgr: ""), C(text: "x", width: 1, sgr: "")])
check(RemoteScreen.lines([wide], cols: 4, mask: none) == ["界 x"], "wide characters and unwritten cells")

// No control character reaches the browser: NUL (an unwritten cell), ESC, BEL, C1 are spaces or dropped.
let ctl = RemoteScreen.Row(wrapped: false, cells: [C(text: "\u{0}", width: 1, sgr: ""), C(text: "a\u{1b}]52;c;x\u{7}", width: 1, sgr: ""), C(text: "\u{9b}", width: 1, sgr: ""), C(text: "\u{0}", width: 1, sgr: "")])
check(RemoteScreen.lines([ctl], cols: 4, mask: none) == [" a]52;c;x"], "control characters dropped, NUL a space, trailing NUL trimmed")

// A secret on one row: that line plain and masked, the others untouched.
let lines = RemoteScreen.lines([row("key=SECRET123", sgr: "32"), row("ok", sgr: "33")], cols: 20, mask: mask)
check(lines == ["key=‹•••›", "\(esc)[0;33mok\(esc)[0m"], "masked line plain, others coloured")
check(!lines.joined().contains("SECRET"), "secret gone")

// A secret soft-wrapped over two rows is masked as one line, still two rows.
let wrapped = RemoteScreen.lines([row("tok SECRE"), row("T123 end", wrapped: true), row("next")], cols: 9, mask: mask)
check(wrapped == ["tok ‹•••›", "‹•••› end", "next"], "secret across a soft wrap masked, each half in its own row")
check(!wrapped.joined().contains("SECRE") && !wrapped.joined().contains("T123"), "no half of the secret left")

// A token the AI's own layout broke over two rows (no soft wrap: the terminal saw a line end), indented: joined, masked.
let hard = RemoteScreen.lines([row("key: SECRE"), row("  T123 ok")], cols: 20, mask: mask)
check(hard == ["key: ‹•••›", "  ‹•••› ok"], "secret broken over rows by the program's own layout masked")
// A private key over many rows: every row of it hidden (the mask reads lines joined by \n).
let pem = { (s: String) in s.replacingOccurrences(of: "-----BEGIN KEY-----\n[^\n]*\n[^\n]*\n-----END KEY-----", with: "‹•••›", options: .regularExpression) }
let key = RemoteScreen.lines([row("$ cat k"), row("-----BEGIN KEY-----"), row("AAAA"), row("BBBB"), row("-----END KEY-----"), row("$")], cols: 30, mask: pem)
check(key == ["$ cat k", "‹•••›", "‹•••›", "‹•••›", "‹•••›", "$"], "a secret over many lines: every row of it hidden")
// Nothing hidden: rows keep their colours; a mask that writes something else hides everything it touched.
check(RemoteScreen.lines([row("plain", sgr: "32")], cols: 9, mask: none) == ["\(esc)[0;32mplain\(esc)[0m"], "nothing masked: colours kept")
check(RemoteScreen.lines([row("ab SECRET123 cd"), row("next")], cols: 20, mask: { $0.replacingOccurrences(of: "SECRET123", with: "***") }) == ["‹•••›", "‹•••›"],
      "a mask that can't be lined up: all it read is hidden")
// The flags: kept characters are the masked text's own, in order.
let fl = RemoteScreen.maskedFlags(Array("a SECRET b SECRET c".unicodeScalars), Array("a ‹•••› b ‹•••› c".unicodeScalars))
check(fl.map { $0.map { $0 ? "x" : "." }.joined() } == "..xxxxxx...xxxxxx..", "masked flags of two secrets")

// Frames: the first clears and draws all; the next only what changed; the cursor always goes last.
let full = RemoteScreen.frame(from: nil, to: ["a", "b"], cursor: (row: 1, col: 3))
check(full == "\(esc)[0m\(esc)[H\(esc)[2J\(esc)[1;1H\(esc)[0m\(esc)[2Ka\(esc)[2;1H\(esc)[0m\(esc)[2Kb\(esc)[0m\(esc)[2;4H", "full frame")
let diff = RemoteScreen.frame(from: ["a", "b"], to: ["a", "c", "d"], cursor: (row: 0, col: 0))
check(diff == "\(esc)[2;1H\(esc)[0m\(esc)[2Kc\(esc)[3;1H\(esc)[0m\(esc)[2Kd\(esc)[0m\(esc)[1;1H", "diff frame: changed and new rows only")

print(failed == 0 ? "all passed" : "\(failed) failed")
exit(failed == 0 ? 0 : 1)
