import Foundation

// The live terminal on the web (RemoteControl's `watch`): a session's screen as its terminal on this Mac shows it, drawn
// row by row into the browser's xterm.js. Not the pty's bytes: rows read back after the terminal parsed them. So a secret
// is masked on the whole screen at once (in a raw stream it can be split across two reads or by a colour code; on a screen,
// across rows: see `lines`), and nothing a program prints reaches the browser but text and colours: no clipboard writes
// (OSC 52), titles, links, mode switches or replies.
// The browser only shows it; it never sizes the pty or types into it.
enum RemoteScreen {
    /// One cell: its text ("" for a cell never written), its width (0 for the second half of a wide character) and its
    /// colours and style as SGR parameters ("" for the default, else e.g. "1;31").
    struct Cell: Equatable {
        var text: String
        var width: Int
        var sgr: String
    }

    struct Row: Equatable {
        /// A soft-wrapped continuation of the row above.
        var wrapped: Bool
        var cells: [Cell]
    }

    /// What the mask (redactMore) puts in place of a secret.
    static let mask = Array("‹•••›".unicodeScalars)

    /// Each row as a line of text with its colours. What `mask` hides is found on the whole screen, read twice: rows as
    /// lines (a soft-wrapped row joined to the one before: a secret wrapped by the terminal; lines joined by \n: a private
    /// key over many rows), and every row joined to the next without its blanks at either end (a token an AI's own layout
    /// broke over rows, where the terminal sees no wrap). A row with any character hidden by either is drawn plain, each
    /// hidden run as ‹•••›, in its own place; the others keep their colours. `plain`: no colours at all (a frame too big
    /// with them). windows/src/remotescreen.js does the same, character for character.
    static func lines(_ rows: [Row], cols: Int, plain: Bool = false, mask: (String) -> String) -> [String] {
        let texts = rows.map { Array(text($0).unicodeScalars) }
        var hidden = texts.map { [Bool](repeating: false, count: $0.count) }
        func end(_ t: [Unicode.Scalar]) -> Int {
            var e = t.count
            while e > 0, t[e - 1] == " " { e -= 1 }
            return e
        }
        // One reading: the rows' pieces (row, from, to) and the separators between them.
        func read(_ parts: [(row: Int, from: Int, to: Int)?]) {
            var chars: [Unicode.Scalar] = []
            var whereFrom: [(Int, Int)?] = []
            for p in parts {
                guard let p else {
                    chars.append("\n")
                    whereFrom.append(nil)
                    continue
                }
                for x in p.from ..< p.to {
                    chars.append(texts[p.row][x])
                    whereFrom.append((p.row, x))
                }
            }
            var view = String.UnicodeScalarView()
            view.append(contentsOf: chars)
            let text = String(view)
            let masked = mask(text)
            guard masked != text else { return }
            let flags = maskedFlags(chars, Array(masked.unicodeScalars))
            for (k, w) in whereFrom.enumerated() {
                if let w, flags?[k] ?? true { hidden[w.0][w.1] = true }
            }
        }
        var asLines: [(row: Int, from: Int, to: Int)?] = []
        var joined: [(row: Int, from: Int, to: Int)?] = []
        for (r, t) in texts.enumerated() {
            let wrapsOn = r + 1 < rows.count && rows[r + 1].wrapped
            asLines.append((r, 0, wrapsOn ? t.count : end(t)))
            if !wrapsOn, r + 1 < rows.count { asLines.append(nil) }
            var start = 0
            while start < t.count, t[start] == " " { start += 1 }
            joined.append((r, start, max(start, end(t))))
        }
        read(asLines)
        read(joined)
        return rows.indices.map { i in
            guard hidden[i].contains(true) else { return plain ? trimmed(text(rows[i])) : styled(rows[i]) }
            var s = String.UnicodeScalarView()
            for (k, c) in texts[i].enumerated() {
                if !hidden[i][k] { s.append(c) } else if k == 0 || !hidden[i][k - 1] { s.append(contentsOf: Self.mask) }
            }
            return String(trimmed(String(s)).prefix(max(cols, 1)))
        }
    }

    /// Which characters of `orig` its masked text `masked` left out: true for each one a ‹•••› took the place of. Every
    /// character kept is one `masked` shows, in its order, so what's drawn from these flags never holds more than the masked
    /// text does. Nil when the two can't be lined up (a mask that writes something else): then all of it counts as masked.
    static func maskedFlags(_ orig: [Unicode.Scalar], _ masked: [Unicode.Scalar]) -> [Bool]? {
        func maskAt(_ a: [Unicode.Scalar], _ j: Int) -> Bool {
            j + mask.count <= a.count && (0 ..< mask.count).allSatisfy { a[j + $0] == mask[$0] }
        }
        var flags = [Bool](repeating: false, count: orig.count)
        var i = 0, j = 0
        while j < masked.count {
            let isMask = maskAt(masked, j)
            if i < orig.count, orig[i] == masked[j], !isMask || maskAt(orig, i) {
                // A literal character, or a ‹•••› that was there already.
                let n = isMask ? mask.count : 1
                i += n
                j += n
                continue
            }
            guard isMask else { return nil }
            // A secret: it ends where the text after this ‹•••› (up to the next one, or the end) starts again in the original.
            var next = j + mask.count
            while next < masked.count, !maskAt(masked, next) { next += 1 }
            let seg = Array(masked[(j + mask.count) ..< next])
            func fits(_ k: Int) -> Bool { (0 ..< seg.count).allSatisfy { orig[k + $0] == seg[$0] } }
            var k = -1
            if next == masked.count {
                let at = orig.count - seg.count
                if at > i, fits(at) { k = at }
            } else {
                var at = i + 1
                while at + seg.count < orig.count {
                    if fits(at) { k = at; break }
                    at += 1
                }
            }
            guard k >= 0 else { return nil }
            for x in i ..< k { flags[x] = true }
            i = k
            j += mask.count
        }
        for x in i ..< orig.count { flags[x] = true }
        return flags
    }

    /// What it takes to bring a screen showing `old` (nil: whatever it shows) to `new`: the rows that changed, each
    /// cleared and drawn again, then the cursor where the terminal has it.
    static func frame(from old: [String]?, to new: [String], cursor: (row: Int, col: Int)) -> String {
        var s = old == nil ? "\u{1b}[0m\u{1b}[H\u{1b}[2J" : ""
        for (i, line) in new.enumerated() where old.map({ i >= $0.count || $0[i] != line }) ?? true {
            s += "\u{1b}[\(i + 1);1H\u{1b}[0m\u{1b}[2K" + line
        }
        return s + "\u{1b}[0m\u{1b}[\(cursor.row + 1);\(cursor.col + 1)H"
    }

    private static func text(_ row: Row) -> String {
        row.cells.filter { $0.width > 0 }.map { glyph($0.text) }.joined()
    }

    /// A cell's text as drawn: never a control character (an unwritten cell holds NUL), a space when nothing is left.
    private static func glyph(_ text: String) -> String {
        let t = String(String.UnicodeScalarView(text.unicodeScalars.filter { $0.value >= 0x20 && !(0x7f ... 0x9f).contains($0.value) }))
        return t.isEmpty ? " " : t
    }

    private static func trimmed(_ s: String) -> String {
        var s = s
        while s.hasSuffix(" ") { s.removeLast() }
        return s
    }

    private static func styled(_ row: Row) -> String {
        var cells = row.cells.filter { $0.width > 0 }
        // Blank cells at the end draw nothing (a coloured background still does).
        while let last = cells.last, last.sgr.isEmpty, glyph(last.text) == " " { cells.removeLast() }
        var s = ""
        var current = ""
        for cell in cells {
            if cell.sgr != current {
                s += "\u{1b}[0" + (cell.sgr.isEmpty ? "" : ";" + cell.sgr) + "m"
                current = cell.sgr
            }
            s += glyph(cell.text)
        }
        return current.isEmpty ? s : s + "\u{1b}[0m"
    }
}
