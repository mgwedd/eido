import Darwin
import Dispatch
import Foundation

/// How the bridge ends on SIGTERM or SIGINT (#867). launchd kills a job 20 seconds after
/// SIGTERM, and the longest child (a file op) may run 30, so the bridge cannot wait for every
/// child. It lets accepted requests finish for `drainSeconds`, then ends the children still
/// running, so no write goes on after the bridge is gone. A request whose child was ended is
/// answered `timeout`, the code for "may have run", while the connection is still open.
public enum BridgeShutdown {
  /// Accepted requests may finish for this long after the sockets stop accepting.
  public static let drainSeconds: TimeInterval = 15
  /// After the children are ended, the requests that were waiting on them get this long to be
  /// answered. The two together stay under launchd's 20 seconds.
  public static let graceSeconds: TimeInterval = 3

  public struct Report: Equatable {
    /// Every accepted request finished within the drain.
    public let drained: Bool
    /// The children still running after the drain, which were ended.
    public let endedChildren: Int
  }

  /// Runs `onSignal` for each signal on a queue of its own, not the main queue: an EventKit call
  /// runs on the main actor and may take long, and the handler must not wait behind it. The
  /// returned sources must be kept for as long as the signals are wanted.
  public static func watch(
    _ signals: [Int32] = [SIGTERM, SIGINT], onSignal: @escaping @Sendable () -> Void
  ) -> [DispatchSourceSignal] {
    let queue = DispatchQueue(label: "eido.bridge.shutdown")
    return signals.map { number in
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: queue)
      source.setEventHandler(handler: onSignal)
      source.resume()
      return source
    }
  }

  /// Waits for accepted requests, ends the children still running when the drain is over, and
  /// gives the requests that waited on them time to answer. Each of `waits` takes the seconds it
  /// may wait and says whether its server is idle (`BridgeServer.waitForConnections`); they
  /// share one drain deadline, so two servers do not take twice as long.
  @discardableResult
  public static func finish(
    waits: [(TimeInterval) -> Bool], children: ChildProcesses = .shared,
    drain: TimeInterval = drainSeconds, grace: TimeInterval = graceSeconds,
    log: (String) -> Void = { BridgeLog.standardError($0) }
  ) -> Report {
    let drainEnd = Date().addingTimeInterval(drain)
    var drained = true
    for wait in waits where !wait(max(drainEnd.timeIntervalSinceNow, 0)) { drained = false }
    let ended = children.killAll()
    if ended > 0 {
      log("shutdown: ended \(ended) child process(es) still running after \(drain) s")
      let graceEnd = Date().addingTimeInterval(grace)
      for wait in waits { _ = wait(max(graceEnd.timeIntervalSinceNow, 0)) }
    }
    return Report(drained: drained, endedChildren: ended)
  }
}
