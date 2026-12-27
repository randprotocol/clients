import Foundation

/// The check that the recovery phrase was written down: three of its words, asked for by number.
/// Pure, and seedable through the generator it is given; the words themselves come from the core
/// (`RandCore.recoveryPhrase`) and are never kept here.
struct RecoveryPhraseCheck: Equatable {
    static let asked = 3

    /// Zero-based, ascending, all different.
    let positions: [Int]

    init<G: RandomNumberGenerator>(wordCount: Int, using generator: inout G) {
        positions = Array((0..<wordCount).shuffled(using: &generator).prefix(Self.asked)).sorted()
    }

    init(wordCount: Int) {
        var system = SystemRandomNumberGenerator()
        self.init(wordCount: wordCount, using: &system)
    }

    /// Whether `answers`, in the order of `positions`, are the words at those positions. Case and
    /// the spaces around a word do not count; everything else does.
    func passes(words: [String], answers: [String]) -> Bool {
        guard !positions.isEmpty, answers.count == positions.count else { return false }
        return zip(positions, answers).allSatisfy { position, answer in
            words.indices.contains(position) && Self.clean(answer) == words[position]
        }
    }

    /// Every field has something in it.
    static func complete(_ answers: [String]) -> Bool { answers.allSatisfy { !clean($0).isEmpty } }

    private static func clean(_ s: String) -> String {
        s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(with: Locale(identifier: "en_US_POSIX"))
    }
}
