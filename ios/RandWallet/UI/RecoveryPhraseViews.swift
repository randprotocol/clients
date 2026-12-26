import SwiftUI
import UIKit

/// The 24 words, numbered, two to a row and read left to right in every language (the words are
/// always English). Not selectable and with no copy button: the phrase is for paper.
struct RecoveryWordsGrid: View {
    let words: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Card {
                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 10) {
                    ForEach(Array(stride(from: 0, to: words.count, by: 2)), id: \.self) { i in
                        GridRow {
                            cell(i)
                            if i + 1 < words.count { cell(i + 1) }
                        }
                    }
                }
                .environment(\.layoutDirection, .leftToRight)
            }
            Text("The words are always in English.").font(.ui(13)).foregroundColor(Theme.textMute)
        }
    }

    private func cell(_ i: Int) -> some View {
        HStack(spacing: 8) {
            Text(verbatim: "\(i + 1)").foregroundColor(Theme.textMute).frame(width: 24, alignment: .trailing)
            Text(verbatim: words[i]).foregroundColor(Theme.text).lineLimit(1).minimumScaleFactor(0.7)
        }
        .font(.mono)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// Settings → Backup → Show recovery phrase. The caller has authenticated.
struct RevealPhraseView: View {
    let words: [String]
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundColor(Theme.warning)
                        Text("Never share this. Anyone who has it controls your funds.").font(.ui(14)).foregroundColor(Theme.text)
                    }
                    RecoveryWordsGrid(words: words)
                }
                .padding(20)
            }
            .screenBackground()
            .navigationTitle("Recovery phrase")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .navigationBarTrailing) { Button("Done") { dismiss() } } }
        }
    }
}

/// A multi-line field for a key, a key file or a recovery phrase. SwiftUI's `TextEditor` can turn
/// autocorrection off but not smart quotes and dashes, spell checking or inline prediction, each of
/// which may change what was typed or show it where it should not be.
struct SecretEditor: UIViewRepresentable {
    @Binding var text: String

    func makeUIView(context: Context) -> UITextView {
        let v = UITextView()
        v.delegate = context.coordinator
        v.backgroundColor = .clear
        v.textColor = UIColor(Theme.text)
        v.font = UIFont(name: Typeface.monoName, size: 13) ?? .monospacedSystemFont(ofSize: 13, weight: .regular)
        v.keyboardType = .asciiCapable
        v.autocapitalizationType = .none
        v.autocorrectionType = .no
        v.spellCheckingType = .no
        v.smartQuotesType = .no
        v.smartDashesType = .no
        v.smartInsertDeleteType = .no
        if #available(iOS 17.0, *) { v.inlinePredictionType = .no }
        // Keys and phrases read left to right in every language.
        v.semanticContentAttribute = .forceLeftToRight
        v.textAlignment = .left
        return v
    }

    func updateUIView(_ v: UITextView, context: Context) {
        context.coordinator.text = $text
        if v.text != text { v.text = text }
    }

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var text: Binding<String>
        init(text: Binding<String>) { self.text = text }
        func textViewDidChange(_ v: UITextView) { text.wrappedValue = v.text }
    }
}
