import XCTest
@testable import RandWallet

/// The written-copy check, the core's phrase errors, and the phrase itself through the core.
final class RecoveryPhraseTests: XCTestCase {
    /// SplitMix64: the same positions for the same seed.
    private struct Seeded: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }

    private let words = (1...24).map { "word\($0)" }

    private func check(seed: UInt64) -> RecoveryPhraseCheck {
        var g = Seeded(state: seed)
        return RecoveryPhraseCheck(wordCount: 24, using: &g)
    }

    // MARK: the check

    func testAsksForThreeDifferentWordsInOrder() {
        var seen = Set<Int>()
        for seed in 0..<500 {
            let p = check(seed: UInt64(seed)).positions
            XCTAssertEqual(p.count, 3)
            XCTAssertEqual(Set(p).count, 3)
            XCTAssertEqual(p, p.sorted())
            XCTAssertTrue(p.allSatisfy { (0..<24).contains($0) })
            seen.formUnion(p)
        }
        XCTAssertEqual(seen, Set(0..<24), "every word can be asked for")
    }

    func testTheSameSeedAsksForTheSameWords() {
        XCTAssertEqual(check(seed: 7), check(seed: 7))
        XCTAssertGreaterThan(Set((0..<20).map { check(seed: $0).positions }).count, 1)
    }

    func testPassesOnlyOnTheWordsAtThosePositions() {
        let c = check(seed: 1)
        let right = c.positions.map { words[$0] }
        XCTAssertTrue(c.passes(words: words, answers: right))
        XCTAssertTrue(c.passes(words: words, answers: right.map { "  \($0.uppercased())\n" }), "case and spaces do not count")
        for i in right.indices {
            var wrong = right
            wrong[i] = "zoo"
            XCTAssertFalse(c.passes(words: words, answers: wrong))
            wrong[i] = ""
            XCTAssertFalse(c.passes(words: words, answers: wrong))
        }
        XCTAssertFalse(c.passes(words: words, answers: right.reversed()), "the right words in the wrong fields")
        XCTAssertFalse(c.passes(words: words, answers: Array(right.dropLast())))
        XCTAssertFalse(c.passes(words: words, answers: []))
        XCTAssertFalse(c.passes(words: [], answers: right))
    }

    func testAnEmptyPhraseNeverPasses() {
        XCTAssertFalse(RecoveryPhraseCheck(wordCount: 0).passes(words: [], answers: []))
    }

    func testCompleteNeedsEveryField() {
        XCTAssertTrue(RecoveryPhraseCheck.complete(["a", "b", "c"]))
        XCTAssertFalse(RecoveryPhraseCheck.complete(["a", " ", "c"]))
    }

    // MARK: the errors

    private static let checksum = "these 24 words do not belong together: check each word and their order"

    func testPhraseErrorsAreMappedInEveryLanguage() throws {
        // English is the key itself, so a missing rule would not show there: the catalog must also
        // hold a translation of each sentence, with its number, in every other language.
        XCTAssertEqual(CoreErrors.localized("a recovery phrase is 24 words; this has 23"),
                       String(localized: "a recovery phrase is 24 words; this has \("23")"))
        XCTAssertEqual(CoreErrors.localized("word 7 is not a recovery phrase word"),
                       String(localized: "word \("7") is not a recovery phrase word"))
        XCTAssertEqual(CoreErrors.localized(Self.checksum),
                       String(localized: "these 24 words do not belong together: check each word and their order"))
        let codes = Bundle.main.localizations.filter { $0 != "en" && $0 != "Base" }
        XCTAssertEqual(codes.count, 19)
        for code in codes {
            let bundle = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: code, ofType: "lproj"))))
            for key in ["a recovery phrase is 24 words; this has %@", "word %@ is not a recovery phrase word"] {
                let t = bundle.localizedString(forKey: key, value: nil, table: nil)
                XCTAssertNotEqual(t, key, code)
                XCTAssertTrue(String(format: t, "17").contains("17"), "\(code): \(t)")
            }
            XCTAssertNotEqual(bundle.localizedString(forKey: Self.checksum, value: nil, table: nil), Self.checksum, code)
        }
    }

    // MARK: through the core

    private static let zeroKey = String(repeating: "0", count: 64)

    func testTheAllZeroKeysPhrase() throws {
        XCTAssertEqual(try RandCore.recoveryPhrase(spendKey: Self.zeroKey),
                       (Array(repeating: "abandon", count: 23) + ["art"]).joined(separator: " "))
    }

    func testAPhraseImportsToTheSameWallet() throws {
        let w = try RandCore.keygen()
        let phrase = try RandCore.recoveryPhrase(spendKey: w.spendKey)
        let list = phrase.components(separatedBy: " ")
        XCTAssertEqual(list.count, 24)
        XCTAssertEqual(try RandCore.importKey(phrase).address, w.address)
        let written = list.enumerated().map { "\($0.offset + 1). \($0.element.capitalized)" }.joined(separator: "\n")
        XCTAssertEqual(try RandCore.importKey(written), w)
    }

    /// The core's own sentences are the ones `CoreErrors` knows.
    func testTheCoreRefusesABadPhraseInTheMappedWords() throws {
        func message(_ input: String) -> String? {
            do { _ = try RandCore.importKey(input); return nil } catch { return (error as? RandCore.CoreError)?.message }
        }
        let good = Array(repeating: "abandon", count: 23) + ["art"]
        XCTAssertEqual(message(good.dropLast().joined(separator: " ")), "a recovery phrase is 24 words; this has 23")
        var unknown = good
        unknown[6] = "kage" // not "rand": four letters are enough for a word, and that is "random"
        XCTAssertEqual(message(unknown.joined(separator: " ")), "word 7 is not a recovery phrase word")
        XCTAssertEqual(message(Array(repeating: "abandon", count: 24).joined(separator: " ")), Self.checksum)
    }
}
