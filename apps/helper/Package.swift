// swift-tools-version: 5.9
import Foundation
import PackageDescription

let info = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent(
  "Info.plist"
).path
let readerInfo = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
  .appendingPathComponent("Sources/eido-messages-reader/Info.plist").path
let package = Package(
  name: "EidoHelper",
  platforms: [.macOS(.v14)],
  products: [
    .executable(name: "eido-helper", targets: ["eido-helper"]),
    .executable(name: "eido-messages-reader", targets: ["eido-messages-reader"]),
  ],
  targets: [
    .target(name: "EidoHelperKit"),
    .executableTarget(
      name: "eido-helper", dependencies: ["EidoHelperKit"],
      linkerSettings: [
        .unsafeFlags(
          [
            "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker",
            info,
          ], .when(platforms: [.macOS]))
      ]),
    .testTarget(name: "EidoHelperKitTests", dependencies: ["EidoHelperKit"]),
    // The Messages reader is its own binary with its own Full Disk Access grant (ADR 0014). It
    // does not link EidoHelperKit, so the EventKit Helper never holds chat.db access.
    .target(name: "EidoMessagesReaderKit"),
    .executableTarget(
      name: "eido-messages-reader", dependencies: ["EidoMessagesReaderKit"],
      exclude: ["Info.plist"],
      linkerSettings: [
        .unsafeFlags(
          [
            "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker",
            readerInfo,
          ], .when(platforms: [.macOS]))
      ]),
    .testTarget(name: "EidoMessagesReaderKitTests", dependencies: ["EidoMessagesReaderKit"]),
  ]
)
