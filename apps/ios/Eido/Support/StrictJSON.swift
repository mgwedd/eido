import Foundation

/// Reads JSON text into a `JSONValue`, and refuses text that two readers could understand
/// differently: a repeated key, a lone surrogate, a raw control character, anything after the
/// value, or nesting deeper than `maxDepth`.
///
/// An approval shows what this reader returned and signs the hash of the same bytes, so there must
/// be exactly one reading of them.
struct StrictJSON {
    enum Problem: Error, Equatable { case malformed, repeatedKey, tooDeep }

    static let maxDepth = 32

    private let bytes: [UInt8]
    private var at = 0

    static func parse(_ text: String) throws -> JSONValue {
        var reader = StrictJSON(bytes: Array(text.utf8))
        let value = try reader.value(depth: 0)
        reader.skipSpace()
        guard reader.at == reader.bytes.count else { throw Problem.malformed }
        return value
    }

    private init(bytes: [UInt8]) { self.bytes = bytes }

    private var next: UInt8? { at < bytes.count ? bytes[at] : nil }

    private mutating func skipSpace() {
        while let byte = next, byte == 0x20 || byte == 0x09 || byte == 0x0A || byte == 0x0D { at += 1 }
    }

    private mutating func expect(_ literal: String) throws {
        for byte in literal.utf8 {
            guard next == byte else { throw Problem.malformed }
            at += 1
        }
    }

    private mutating func value(depth: Int) throws -> JSONValue {
        guard depth <= Self.maxDepth else { throw Problem.tooDeep }
        skipSpace()
        switch next {
        case UInt8(ascii: "{"): return .object(try object(depth: depth))
        case UInt8(ascii: "["): return .array(try array(depth: depth))
        case UInt8(ascii: "\""): return .string(try string())
        case UInt8(ascii: "t"): try expect("true"); return .bool(true)
        case UInt8(ascii: "f"): try expect("false"); return .bool(false)
        case UInt8(ascii: "n"): try expect("null"); return .null
        default: return .number(try number())
        }
    }

    private mutating func object(depth: Int) throws -> [String: JSONValue] {
        var members: [String: JSONValue] = [:]
        // Swift compares strings by what they look like, so "é" written two ways counts as one key
        // and is refused too.
        try expect("{")
        skipSpace()
        if next == UInt8(ascii: "}") { at += 1; return members }
        while true {
            skipSpace()
            let key = try string()
            skipSpace()
            try expect(":")
            let member = try value(depth: depth + 1)
            guard members.updateValue(member, forKey: key) == nil else { throw Problem.repeatedKey }
            skipSpace()
            if next == UInt8(ascii: ",") { at += 1; continue }
            try expect("}")
            return members
        }
    }

    private mutating func array(depth: Int) throws -> [JSONValue] {
        var items: [JSONValue] = []
        try expect("[")
        skipSpace()
        if next == UInt8(ascii: "]") { at += 1; return items }
        while true {
            items.append(try value(depth: depth + 1))
            skipSpace()
            if next == UInt8(ascii: ",") { at += 1; continue }
            try expect("]")
            return items
        }
    }

    private mutating func string() throws -> String {
        try expect("\"")
        var text: [UInt8] = []
        while let byte = next {
            at += 1
            switch byte {
            case UInt8(ascii: "\""):
                guard let string = String(validating: text, as: UTF8.self) else { throw Problem.malformed }
                return string
            case UInt8(ascii: "\\"):
                text.append(contentsOf: try escape())
            case 0..<0x20:
                throw Problem.malformed
            default:
                text.append(byte)
            }
        }
        throw Problem.malformed
    }

    private mutating func escape() throws -> [UInt8] {
        guard let byte = next else { throw Problem.malformed }
        at += 1
        switch byte {
        case UInt8(ascii: "\""), UInt8(ascii: "\\"), UInt8(ascii: "/"): return [byte]
        case UInt8(ascii: "b"): return [0x08]
        case UInt8(ascii: "f"): return [0x0C]
        case UInt8(ascii: "n"): return [0x0A]
        case UInt8(ascii: "r"): return [0x0D]
        case UInt8(ascii: "t"): return [0x09]
        case UInt8(ascii: "u"): break
        default: throw Problem.malformed
        }
        var code = UInt32(try hex4())
        if (0xD800..<0xDC00).contains(code) {
            try expect("\\u")
            let low = UInt32(try hex4())
            guard (0xDC00..<0xE000).contains(low) else { throw Problem.malformed }
            code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
        }
        // A lone low surrogate is not a scalar, so this refuses it.
        guard let scalar = Unicode.Scalar(code) else { throw Problem.malformed }
        return Array(String(Character(scalar)).utf8)
    }

    private mutating func hex4() throws -> UInt16 {
        guard at + 4 <= bytes.count else { throw Problem.malformed }
        var code: UInt16 = 0
        for _ in 0..<4 {
            guard let digit = Character(Unicode.Scalar(bytes[at])).hexDigitValue else { throw Problem.malformed }
            code = code << 4 | UInt16(digit)
            at += 1
        }
        return code
    }

    private mutating func number() throws -> Double {
        let start = at
        func digits(_ reader: inout StrictJSON) throws {
            let first = reader.at
            while let byte = reader.next, (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(byte) { reader.at += 1 }
            guard reader.at > first else { throw Problem.malformed }
        }
        if next == UInt8(ascii: "-") { at += 1 }
        if next == UInt8(ascii: "0") { at += 1 } else { try digits(&self) }
        if next == UInt8(ascii: ".") { at += 1; try digits(&self) }
        if next == UInt8(ascii: "e") || next == UInt8(ascii: "E") {
            at += 1
            if next == UInt8(ascii: "+") || next == UInt8(ascii: "-") { at += 1 }
            try digits(&self)
        }
        guard let value = Double(String(decoding: bytes[start..<at], as: UTF8.self)), value.isFinite else {
            throw Problem.malformed
        }
        return value
    }
}
