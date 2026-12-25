import Compression
import Foundation

/// Unpacks raw DEFLATE (RFC 1951), as `zlib.deflateRawSync` writes it, and stops at a limit. Apple's
/// one-call form has no limit, and a few kilobytes can unpack to gigabytes.
enum Inflate {
    private static let step = 256 << 10

    static func raw(_ data: Data, limit: Int) throws -> Data {
        guard !data.isEmpty else { throw PocketError.unreadable }
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK
        else { throw PocketError.unreadable }
        defer { compression_stream_destroy(stream) }
        let room = UnsafeMutablePointer<UInt8>.allocate(capacity: step)
        defer {
            room.update(repeating: 0, count: step)
            room.deallocate()
        }
        // The last lines above read the whole room, so it has to hold something from the start.
        room.initialize(repeating: 0, count: step)
        var unpacked = Data()
        try data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            guard let start = bytes.bindMemory(to: UInt8.self).baseAddress else { throw PocketError.unreadable }
            stream.pointee.src_ptr = start
            stream.pointee.src_size = bytes.count
            while true {
                stream.pointee.dst_ptr = room
                stream.pointee.dst_size = step
                let status = compression_stream_process(stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                let made = step - stream.pointee.dst_size
                guard unpacked.count + made <= limit else { throw PocketError.tooLarge }
                unpacked.append(room, count: made)
                if status == COMPRESSION_STATUS_END { return }
                // With the whole input given, a step that makes nothing means that the end is missing.
                guard status == COMPRESSION_STATUS_OK, made > 0 else { throw PocketError.unreadable }
            }
        }
        return unpacked
    }
}
