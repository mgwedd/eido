import XCTest

/// Temporary: the audit of the "Hidden names" card never ends, so each kind of check is asked for by
/// itself, and the card once at full size. A part that ends says so; the one that hangs says only that it
/// started. No finding fails here.
@MainActor
final class NamesProbe: XCTestCase {
    func testDynamicType() throws { try probe(.dynamicType, "dynamicType") }
    func testTextClipped() throws { try probe(.textClipped, "textClipped") }
    func testContrast() throws { try probe(.contrast, "contrast") }
    func testHitRegion() throws { try probe(.hitRegion, "hitRegion") }
    func testElementDetection() throws { try probe(.elementDetection, "elementDetection") }
    func testSufficientElementDescription() throws {
        try probe(.sufficientElementDescription, "sufficientElementDescription")
    }
    func testTrait() throws { try probe(.trait, "trait") }
    func testFullSize() throws { try probe(.all, "all, at full size", isFull: true) }

    private func probe(_ kind: XCUIAccessibilityAuditType, _ name: String, isFull: Bool = false) throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        try demo.open("Hidden names")
        if isFull { try demo.openFull() }
        say("start \(name)")
        try demo.app.performAccessibilityAudit(for: kind) { issue in
            self.say("\(name) finds: \(issue.compactDescription) [\(issue.element?.label ?? "no element")]")
            return true
        }
        say("end \(name)")
    }

    /// Written at once, so that it is there when what comes next never returns. "AUDIT" gets it into the
    /// step's log.
    private nonisolated func say(_ words: String) {
        FileHandle.standardOutput.write(Data("AUDIT probe \(Date()): \(words)\n".utf8))
    }
}
