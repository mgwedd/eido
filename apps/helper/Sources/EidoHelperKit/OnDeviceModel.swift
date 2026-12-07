import Foundation

#if canImport(FoundationModels)
  import FoundationModels
#endif

// The on-device model (#1064, ADR 0012, "Apple"): Apple's `SystemLanguageModel` as a local
// inference provider. It runs one prompt on this Mac and returns the reply.
//
// What this file never does, and the tests hold it to:
// - It names no network type and no Private Cloud Compute type. The only model it builds is
//   `SystemLanguageModel.default`, which runs on the device; if the framework reports the model
//   unavailable, the answer is "unavailable", never another model.
// - It writes no prompt or reply text anywhere: not to a log, not to an error code.
//
// It serves the data plane over its own socket, not the gate's: prompts hold mail and documents
// that never go to the gate (`apps/helper/README.md`).

// MARK: - The model

/// Why the model cannot run here. The raw values are the codes sent over the socket.
public enum OnDeviceUnavailableReason: String, Equatable, Sendable {
  /// The framework is missing: the OS is older than macOS 26.
  case unsupportedOS = "unsupported_os"
  case deviceNotEligible = "device_not_eligible"
  case appleIntelligenceNotEnabled = "apple_intelligence_not_enabled"
  case modelNotReady = "model_not_ready"
  /// A reason a newer OS added that this build does not know. Still unavailable.
  case other
}

public enum OnDeviceAvailability: Equatable, Sendable {
  case available
  case unavailable(OnDeviceUnavailableReason)
}

/// Why one prompt got no reply. Neither case carries text.
public enum OnDeviceFailure: Error, Equatable, Sendable {
  /// Instructions plus prompt plus reply do not fit the model's context window.
  case contextExceeded
  case failed
}

/// One prompt for the model. Everything is already validated (`OnDeviceRequest.parse`).
public struct OnDevicePrompt: Equatable, Sendable {
  public let kind: String
  public let instructions: String?
  public let prompt: String
  public let maxTokens: Int?
  public let temperature: Double?
}

public protocol OnDeviceModel: Sendable {
  func availability() -> OnDeviceAvailability
  /// The reply text. Throws `OnDeviceFailure` and nothing else.
  func respond(_ prompt: OnDevicePrompt) async throws -> String
}

/// The system model, or "unavailable" where the framework is missing. The request path builds
/// `SystemLanguageModel.default` and nothing else.
public struct SystemOnDeviceModel: OnDeviceModel {
  public init() {}

  public func availability() -> OnDeviceAvailability {
    #if canImport(FoundationModels)
      if #available(macOS 26.0, *) {
        switch SystemLanguageModel.default.availability {
        case .available: return .available
        case .unavailable(let reason):
          switch reason {
          case .deviceNotEligible: return .unavailable(.deviceNotEligible)
          case .appleIntelligenceNotEnabled: return .unavailable(.appleIntelligenceNotEnabled)
          case .modelNotReady: return .unavailable(.modelNotReady)
          @unknown default: return .unavailable(.other)
          }
        }
      }
    #endif
    return .unavailable(.unsupportedOS)
  }

  public func respond(_ prompt: OnDevicePrompt) async throws -> String {
    #if canImport(FoundationModels)
      if #available(macOS 26.0, *) {
        let session = LanguageModelSession(
          model: SystemLanguageModel.default, instructions: prompt.instructions)
        let options = GenerationOptions(
          temperature: prompt.temperature, maximumResponseTokens: prompt.maxTokens)
        do {
          return try await session.respond(to: prompt.prompt, options: options).content
        } catch let error as LanguageModelSession.GenerationError {
          if case .exceededContextWindowSize = error { throw OnDeviceFailure.contextExceeded }
          throw OnDeviceFailure.failed
        } catch {
          throw OnDeviceFailure.failed
        }
      }
    #endif
    throw OnDeviceFailure.failed
  }
}

// MARK: - Requests

/// The failure codes of the on-device socket. They never echo a request value or reply text.
public enum OnDeviceCode: String, Error, Sendable {
  case invalidRequest = "invalid_request"
  case unknownOp = "unknown_op"
  case frameTooLarge = "frame_too_large"
  /// The model is not available here; `availability` says why.
  case unavailable
  case contextExceeded = "context_exceeded"
  /// The model did not answer within `OnDeviceLimits.respondSeconds`.
  case timeout
  /// The model failed, or answered with nothing or more than the reply limit.
  case failed
}

public enum OnDeviceLimits {
  /// Characters (Unicode scalars) a prompt or its instructions may hold. The context is 8,192
  /// tokens (4,096 before macOS 27), so anything near this is refused by the model anyway; the cap bounds what is read.
  public static let textScalars = 32_768
  /// The most reply tokens a request may ask for: the whole context.
  public static let maxTokens = 4_096
  /// The longest the helper waits for a reply. The data plane's own wait must be longer.
  public static let respondSeconds: TimeInterval = 60
  /// A reply longer than this (in UTF-8 bytes) is refused. Four bytes cover the widest scalar.
  public static let replyBytes = maxTokens * 64
  /// Requests the model serves at once. It answers one prompt at a time anyway.
  public static let connections = 2
}

public enum OnDeviceRequest: Equatable {
  case availability
  case respond(OnDevicePrompt)

  public static func parse(_ data: Data) throws -> OnDeviceRequest {
    guard let parsed = try? JSONSerialization.jsonObject(with: data),
      let object = parsed as? [String: Any], let op = object["op"] as? String
    else { throw OnDeviceCode.invalidRequest }
    let keys = Set(object.keys)
    switch op {
    case "availability":
      guard keys == ["op"] else { throw OnDeviceCode.invalidRequest }
      return .availability
    case "respond":
      guard keys.isSuperset(of: ["op", "kind", "prompt"]),
        keys.isSubset(of: ["op", "kind", "prompt", "instructions", "maxTokens", "temperature"]),
        let kind = object["kind"] as? String, isTaskKind(kind),
        let prompt = object["prompt"] as? String, validText(prompt, allowEmpty: false)
      else { throw OnDeviceCode.invalidRequest }
      var instructions: String?
      if let value = object["instructions"] {
        guard let text = value as? String, validText(text, allowEmpty: false) else {
          throw OnDeviceCode.invalidRequest
        }
        instructions = text
      }
      var maxTokens: Int?
      if let value = object["maxTokens"] {
        guard let number = value as? NSNumber, !isBoolean(number),
          let count = Int(exactly: number.doubleValue), count >= 1, count <= OnDeviceLimits.maxTokens
        else { throw OnDeviceCode.invalidRequest }
        maxTokens = count
      }
      var temperature: Double?
      if let value = object["temperature"] {
        guard let number = value as? NSNumber, !isBoolean(number),
          number.doubleValue >= 0, number.doubleValue <= 2
        else { throw OnDeviceCode.invalidRequest }
        temperature = number.doubleValue
      }
      return .respond(
        OnDevicePrompt(
          kind: kind, instructions: instructions, prompt: prompt, maxTokens: maxTokens,
          temperature: temperature))
    default:
      throw OnDeviceCode.unknownOp
    }
  }

  /// A task kind as `@eido/schemas` writes it: lowercase dotted words, such as `ask.answer`.
  private static func isTaskKind(_ value: String) -> Bool {
    value.utf8.count <= 64
      && value.range(
        of: #"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\z"#, options: .regularExpression) != nil
  }

  private static func validText(_ value: String, allowEmpty: Bool) -> Bool {
    (allowEmpty || !value.isEmpty) && value.unicodeScalars.count <= OnDeviceLimits.textScalars
      && !value.contains("\0")
  }

  /// JSON `true` and `false` bridge to `NSNumber`; a count or a temperature is never one.
  private static func isBoolean(_ number: NSNumber) -> Bool {
    CFGetTypeID(number) == CFBooleanGetTypeID()
  }
}

// MARK: - Frames

public enum OnDeviceFrame {
  public static func failure(_ code: OnDeviceCode) -> Data {
    Data("{\"ok\":false,\"code\":\"\(code.rawValue)\"}".utf8)
  }

  public static func availability(_ availability: OnDeviceAvailability) -> Data {
    switch availability {
    case .available:
      return Data(#"{"ok":true,"result":{"available":true}}"#.utf8)
    case .unavailable(let reason):
      return Data(
        "{\"ok\":true,\"result\":{\"available\":false,\"reason\":\"\(reason.rawValue)\"}}".utf8)
    }
  }

  public static func reply(_ text: String) -> Data? {
    guard let body = try? JSONSerialization.data(
      withJSONObject: ["ok": true, "result": ["text": text]], options: [.withoutEscapingSlashes])
    else { return nil }
    return body
  }
}

// MARK: - Handler

/// Serves the on-device socket: `availability` and `respond`, nothing else. It holds no tokens,
/// opens no connection, and writes one fixed-word log line per prompt: the kind and the outcome
/// code, never the prompt or the reply.
public final class OnDeviceHandler: FrameHandler, @unchecked Sendable {
  let model: OnDeviceModel
  let respondSeconds: TimeInterval
  let log: @Sendable (String) -> Void

  public init(
    model: OnDeviceModel, respondSeconds: TimeInterval = OnDeviceLimits.respondSeconds,
    log: @escaping @Sendable (String) -> Void = { BridgeLog.standardError($0) }
  ) {
    self.model = model
    self.respondSeconds = respondSeconds
    self.log = log
  }

  public func handle(_ body: Data) async -> Data {
    let request: OnDeviceRequest
    do {
      request = try OnDeviceRequest.parse(body)
    } catch {
      return OnDeviceFrame.failure(error as? OnDeviceCode ?? .invalidRequest)
    }
    switch request {
    case .availability:
      return OnDeviceFrame.availability(model.availability())
    case .respond(let prompt):
      let outcome = await respond(prompt)
      log("on-device \(prompt.kind): \(outcome.code)")
      return outcome.frame
    }
  }

  private func respond(_ prompt: OnDevicePrompt) async -> (code: String, frame: Data) {
    guard model.availability() == .available else {
      return ("unavailable", OnDeviceFrame.failure(.unavailable))
    }
    let model = self.model
    let answer = await within(
      respondSeconds,
      work: {
        do {
          let text = try await model.respond(prompt)
          guard !text.isEmpty, text.utf8.count <= OnDeviceLimits.replyBytes,
            let frame = OnDeviceFrame.reply(text)
          else { return OnDeviceFrame.failure(.failed) }
          return frame
        } catch OnDeviceFailure.contextExceeded {
          return OnDeviceFrame.failure(.contextExceeded)
        } catch {
          return OnDeviceFrame.failure(.failed)
        }
      }, afterLimit: { _ in })
    guard let answer else { return ("timeout", OnDeviceFrame.failure(.timeout)) }
    return (outcomeCode(answer), answer)
  }

  /// `ok` for a reply frame, else the code the frame carries. Reads only the frame's own
  /// envelope, never the reply text.
  private func outcomeCode(_ frame: Data) -> String {
    guard let object = try? JSONSerialization.jsonObject(with: frame) as? [String: Any],
      object["ok"] as? Bool == false, let code = object["code"] as? String
    else { return "ok" }
    return code
  }
}

// MARK: - Start

/// Starts the on-device model socket for one peer user.
public func startOnDeviceServer(
  _ options: InferenceOptions, model: OnDeviceModel = SystemOnDeviceModel(),
  credentials: PeerCredentials = SocketPeerCredentials()
) throws -> BridgeServer<OnDeviceHandler> {
  guard let peerUID = userID(named: options.peerUser) else {
    throw BridgeStartError.peerUserUnknown
  }
  let server = BridgeServer(
    path: options.socket, peerUID: peerUID, credentials: credentials,
    handler: OnDeviceHandler(model: model), maxConnections: OnDeviceLimits.connections)
  try server.start()
  return server
}
