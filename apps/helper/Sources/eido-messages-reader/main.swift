import Darwin
import Dispatch
import EidoMessagesReaderKit
import Foundation

/// Serves the reader socket until SIGTERM or SIGINT, then removes the socket and exits.
@main struct ReaderMain {
  /// Held for the life of the process so the signal handlers stay installed.
  nonisolated(unsafe) static var signalSources: [DispatchSourceSignal] = []

  static func main() {
    guard
      let options = ReaderOptions.parse(
        Array(CommandLine.arguments.dropFirst()), home: NSHomeDirectory(), owner: getuid())
    else { refuseStart(ReaderStartError.invalidArguments) }
    let server: ReaderServer
    do {
      server = try startReader(options)
    } catch {
      refuseStart(error)
    }
    signalSources = [SIGTERM, SIGINT].map { number in
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
      source.setEventHandler {
        // Stop accepting, let accepted requests finish within launchd's exit timeout, and exit.
        server.stop()
        _ = server.waitForConnections(timeout: 15)
        exit(0)
      }
      source.resume()
      return source
    }
    dispatchMain()
  }

  /// Names the failed start by its fixed code on standard error, which launchd keeps, and exits.
  static func refuseStart(_ error: Error) -> Never {
    let code = (error as? ReaderStartError)?.rawValue ?? ReaderStartError.socketFailed.rawValue
    FileHandle.standardError.write(Data("\(code)\n".utf8))
    exit(1)
  }
}
