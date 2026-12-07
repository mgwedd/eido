import Foundation

/// Reads the message body out of `message.attributedBody`, an `NSArchiver` typedstream.
///
/// The blob is parsed here as plain bytes. Nothing is unarchived: `NSUnarchiver` would
/// instantiate whatever classes the blob names, and the blob is written by whoever sent the
/// message. The body is the first string after the `NSString` (or `NSMutableString`) class entry:
/// the class name is stored with a one-byte length, a `+` (0x2B) marks the C string that follows,
/// then its byte count and its UTF-8 bytes. The count is one byte below 0x80; 0x81 is followed by
/// 2 bytes little-endian, 0x82 by 4 and 0x87 by 8. Reading the 0x81 form as one byte would cut
/// every body of 128 bytes or more.
public enum TypedStream {
  private static let classNames = ["NSString", "NSMutableString"].map { name in
    [UInt8(name.utf8.count)] + Array(name.utf8)
  }
  /// How far past the class name the `+` marker may be. The real layout puts it 5 bytes on.
  private static let markerWindow = 16

  /// The body as text, or nil when the blob has no string or is malformed.
  public static func body(_ blob: Data) -> String? {
    let bytes = [UInt8](blob)
    guard let start = classNames.compactMap({ find($0, in: bytes) }).min() else { return nil }
    var index = start
    let windowEnd = min(bytes.count, start + markerWindow)
    while index < windowEnd, bytes[index] != 0x2B { index += 1 }
    guard index < windowEnd else { return nil }
    index += 1
    guard let (length, next) = readLength(bytes, at: index), length <= bytes.count - next else {
      return nil
    }
    return String(validatingUTF8: bytes[next..<next + length])
  }

  /// The end of the first occurrence of `needle` in `bytes`.
  private static func find(_ needle: [UInt8], in bytes: [UInt8]) -> Int? {
    guard bytes.count >= needle.count else { return nil }
    for start in 0...(bytes.count - needle.count)
    where bytes[start] == needle[0] && Array(bytes[start..<start + needle.count]) == needle {
      return start + needle.count
    }
    return nil
  }

  /// A typedstream integer at `index`: the value and the index after it.
  static func readLength(_ bytes: [UInt8], at index: Int) -> (Int, Int)? {
    guard index < bytes.count else { return nil }
    let tag = bytes[index]
    let width: Int
    switch tag {
    case 0x00..<0x80: return (Int(tag), index + 1)
    case 0x81: width = 2
    case 0x82: width = 4
    case 0x87: width = 8
    default: return nil
    }
    guard bytes.count - index - 1 >= width else { return nil }
    var value: UInt64 = 0
    for offset in (0..<width).reversed() {
      value = value << 8 | UInt64(bytes[index + 1 + offset])
    }
    guard value <= UInt64(Int.max) else { return nil }
    return (Int(value), index + 1 + width)
  }
}

extension String {
  /// Strict UTF-8 decoding: nil on any invalid sequence instead of replacement characters.
  fileprivate init?<Bytes: Collection>(validatingUTF8 bytes: Bytes) where Bytes.Element == UInt8 {
    var scalars = String.UnicodeScalarView()
    var decoder = UTF8()
    var iterator = bytes.makeIterator()
    loop: while true {
      switch decoder.decode(&iterator) {
      case .scalarValue(let scalar): scalars.append(scalar)
      case .emptyInput: break loop
      case .error: return nil
      }
    }
    self.init(scalars)
  }
}
