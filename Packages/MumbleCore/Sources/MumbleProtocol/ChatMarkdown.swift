import Foundation

/// Markdown typed in the composer becomes the HTML that Mumble carries, as
/// Mumble's own desktop client does, so every client shows the formatting.
/// Plain text comes out escaped, with `<br />` for newlines. web/app/markdown.js
/// is the same converter for the browser; both are checked against
/// web/test/fixtures/markdown.json.
public enum ChatMarkdown {
    private static let fence = #/^\s{0,3}```/#
    private static let fenceLanguage = #/[A-Za-z0-9+#-]{1,20}/#
    private static let bullet = #/^\s{0,3}[-*+]\s+(.*)$/#
    private static let numbered = #/^\s{0,3}(\d{1,9})[.)]\s+(.*)$/#
    private static let quote = #/^\s{0,3}>\s?(.*)$/#
    private static let heading = #/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/#
    /// A pasted wall of > would overflow the stack, and nobody can read deeper quotes.
    private static let maximumQuoteDepth = 16
    private static let marks: [(mark: [Character], tag: String)] = [
        (["*", "*"], "b"), (["_", "_"], "b"), (["~", "~"], "s"), (["*"], "i"), (["_"], "i"),
    ]

    /// Markdown that renders to no visible text (a lone ```, > or "# ") is
    /// sent as the plain text it was, so it never arrives as an empty bubble.
    public static func html(from source: String) -> String {
        let html = convert(source)
        if !html.replacingOccurrences(of: "<[^>]*>", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return html
        }
        return source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false).map { escape(String($0)) }.joined(separator: "<br />")
    }

    private static func convert(_ source: String, depth: Int = 0) -> String {
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var out = ""
        // Whether the last thing written was a line of prose, which a
        // following line of prose joins with <br />.
        var afterProse = false
        func block(_ html: String) {
            out += html
            afterProse = false
        }
        var index = 0
        while index < lines.count {
            let line = lines[index]
            if let opening = line.firstMatch(of: fence) {
                let language = Self.language(after: line[opening.range.upperBound...])
                var code: [String] = []
                index += 1
                while index < lines.count, !lines[index].contains(fence) {
                    code.append(lines[index])
                    index += 1
                }
                index += 1
                block("<pre><code\(language.map { " class=\"language-\($0)\"" } ?? "")>\(escape(code.joined(separator: "\n")))</code></pre>")
                continue
            }
            if line.wholeMatch(of: bullet) != nil {
                var items = ""
                while index < lines.count, let match = lines[index].wholeMatch(of: bullet) {
                    items += "<li>\(inline(String(match.1)))</li>"
                    index += 1
                }
                block("<ul>\(items)</ul>")
                continue
            }
            if let first = line.wholeMatch(of: numbered) {
                let start = Int(first.1) ?? 1
                var items = ""
                while index < lines.count, let match = lines[index].wholeMatch(of: numbered) {
                    items += "<li>\(inline(String(match.2)))</li>"
                    index += 1
                }
                block("<ol\(start != 1 ? " start=\"\(start)\"" : "")>\(items)</ol>")
                continue
            }
            if depth < maximumQuoteDepth, line.wholeMatch(of: quote) != nil {
                var quoted: [String] = []
                while index < lines.count, let match = lines[index].wholeMatch(of: quote) {
                    quoted.append(String(match.1))
                    index += 1
                }
                block("<blockquote>\(convert(quoted.joined(separator: "\n"), depth: depth + 1))</blockquote>")
                continue
            }
            if let match = line.wholeMatch(of: heading) {
                block("<h3>\(inline(String(match.1)))</h3>")
                index += 1
                continue
            }
            if afterProse { out += "<br />" }
            out += inline(line)
            afterProse = true
            index += 1
        }
        return out
    }

    /// The word after the opening fence, as a class other clients can
    /// ignore. Anything but a plain name is dropped rather than escaped.
    private static func language(after fence: Substring) -> String? {
        guard let word = fence.split(whereSeparator: \.isWhitespace).first,
              word.wholeMatch(of: fenceLanguage) != nil else { return nil }
        return word.lowercased()
    }

    public static func escape(_ text: String) -> String {
        var escaped = ""
        for character in text {
            switch character {
            case "&": escaped += "&amp;"
            case "<": escaped += "&lt;"
            case ">": escaped += "&gt;"
            case "\"": escaped += "&quot;"
            default: escaped.append(character)
            }
        }
        return escaped
    }

    /// Inline marks: `code`, **bold**, *italic*, _italic_, ~~strike~~,
    /// [text](url) and bare http(s) links. Code spans are taken first, so
    /// nothing inside them is formatted.
    private static func inline(_ string: String) -> String {
        let text = Array(string)
        // Marks that nothing closes from here on, so that they are searched for only once.
        var unclosed: Set<[Character]> = []
        var html = ""
        var index = 0
        while index < text.count {
            let character = text[index]
            if character == "`", let end = firstIndex(of: "`", in: text, from: index + 1), end > index + 1 {
                html += "<code>\(escape(String(text[(index + 1)..<end])))</code>"
                index = end + 1
                continue
            }
            if character == "[", let link = link(in: text, at: index) {
                html += "<a href=\"\(escape(link.url))\">\(inline(link.label))</a>"
                index = link.end
                continue
            }
            if character == "h", boundaryBefore(text, index), let address = webAddress(in: text, at: index, endingAt: "<>\"'") {
                let url = withoutTrailingPunctuation(address)
                html += "<a href=\"\(escape(url))\">\(escape(url))</a>"
                index += url.count
                continue
            }
            if let span = emphasis(text, index, &unclosed) {
                html += "<\(span.tag)>\(inline(span.inner))</\(span.tag)>"
                index = span.end
                continue
            }
            html += escape(String(character))
            index += 1
        }
        return html
    }

    private static func link(in text: [Character], at index: Int) -> (label: String, url: String, end: Int)? {
        guard let close = text[index...].firstIndex(of: "]"), close > index + 1, starts(text, with: ["]", "("], at: close),
              let url = webAddress(in: text, at: close + 2, endingAt: "()<>\"") else { return nil }
        let end = close + 2 + url.count
        guard starts(text, with: [")"], at: end) else { return nil }
        return (String(text[(index + 1)..<close]), url, end + 1)
    }

    /// The http(s) address that starts here, up to a space or one of `delimiters`.
    private static func webAddress(in text: [Character], at index: Int, endingAt delimiters: String) -> String? {
        for scheme in ["https://", "http://"] where starts(text, with: Array(scheme), at: index) {
            let address = text[index...].prefix { !$0.isWhitespace && !delimiters.contains($0) }
            return address.count > scheme.count ? String(address) : nil
        }
        return nil
    }

    /// The punctuation after a link belongs to the sentence, except for a bracket the link opened itself.
    private static func withoutTrailingPunctuation(_ url: String) -> String {
        var trimmed = url
        var unopened = url.filter { $0 == ")" }.count - url.filter { $0 == "(" }.count
        while let last = trimmed.last {
            if last == ")", unopened > 0 {
                unopened -= 1
            } else if !".,;:!?]".contains(last) {
                break
            }
            trimmed.removeLast()
        }
        return trimmed
    }

    private static func emphasis(_ text: [Character], _ index: Int, _ unclosed: inout Set<[Character]>) -> (tag: String, inner: String, end: Int)? {
        for (mark, tag) in marks {
            guard starts(text, with: mark, at: index), !unclosed.contains(mark) else { continue }
            // Underscores inside words (snake_case) are not emphasis.
            if mark[0] == "_" && !boundaryBefore(text, index) { continue }
            let open = index + mark.count
            guard open < text.count, !text[open].isWhitespace, text[open] != mark[0] else { continue }
            var isClosed = false
            var close = find(mark, in: text, from: open + 1)
            while let found = close {
                let after = found + mark.count
                let closesWord = !text[found - 1].isWhitespace && !(mark.count == 1 && after < text.count && text[after] == mark[0])
                let underscoreBoundary = mark[0] != "_" || after >= text.count || !(text[after].isLetter || text[after].isNumber)
                if closesWord && underscoreBoundary {
                    isClosed = true
                    if !text[open..<found].contains("`") { return (tag, String(text[open..<found]), after) }
                }
                close = find(mark, in: text, from: found + 1)
            }
            if !isClosed { unclosed.insert(mark) }
        }
        return nil
    }

    private static func boundaryBefore(_ text: [Character], _ index: Int) -> Bool {
        guard index > 0 else { return true }
        let previous = text[index - 1]
        return !(previous.isLetter || previous.isNumber || previous == "_")
    }

    private static func starts(_ text: [Character], with mark: [Character], at index: Int) -> Bool {
        text[min(index, text.count)...].starts(with: mark)
    }

    private static func find(_ mark: [Character], in text: [Character], from start: Int) -> Int? {
        var index = start
        while index + mark.count <= text.count {
            if starts(text, with: mark, at: index) { return index }
            index += 1
        }
        return nil
    }

    private static func firstIndex(of character: Character, in text: [Character], from start: Int) -> Int? {
        guard start < text.count else { return nil }
        return text[start...].firstIndex(of: character)
    }
}
