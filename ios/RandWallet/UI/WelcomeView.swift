import SwiftUI

struct WelcomeView: View {
    let onReady: () -> Void
    @State private var showCreate = false
    @State private var showImport = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Spacer()
                // The welcome plate, as the shared UI's: the brand in bone on clean ink. There is
                // no wallet yet, so it is the network's face rather than any one wallet's.
                Brand(size: 44, grain: Theme.fieldGrain, hot: Theme.accent)
                    .frame(maxWidth: 420)
                    .frame(maxWidth: .infinity)
                    .frame(height: 176)
                    .background(Theme.field)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusLg, style: .continuous).stroke(Theme.fieldGrain.opacity(0.08)))
                    .padding(.horizontal, 20)
                Text("Rand Wallet").font(.ui(30, .bold)).foregroundColor(Theme.textStrong).padding(.top, 24)
                Text("A shielded wallet for RAND.\nYour balance and payments are private; the chain sees only proofs.")
                    .font(.body15).foregroundColor(Theme.textSoft).multilineTextAlignment(.center).padding(.top, 8).padding(.horizontal, 32)
                Spacer()
                VStack(spacing: 12) {
                    PrimaryButton(title: "Create a new wallet") { showCreate = true }
                    SecondaryButton(title: "I already have a wallet") { showImport = true }
                }
                .padding(.horizontal, 20).padding(.bottom, 24)
            }
            .screenBackground()
            .navigationDestination(isPresented: $showCreate) { CreateWalletView(onDone: onReady) }
            .navigationDestination(isPresented: $showImport) { ImportWalletView(onDone: onReady) }
        }
    }
}

/// The new wallet's recovery phrase, then three of its words typed back. The key is in the Keychain
/// from the moment it is made, so an app killed here opens on a wallet that works and that Home still
/// asks to back up: `hasBackedUpKey` is set only when the check passes.
struct CreateWalletView: View {
    let onDone: () -> Void
    @EnvironmentObject var wallet: WalletService
    @EnvironmentObject var auth: AuthService
    @EnvironmentObject var settings: Settings
    @State private var info: WalletInfo?
    @State private var words: [String] = []
    @State private var saved = false
    @State private var error: String?
    /// Set while the three words are being asked for; a new three each time.
    @State private var check: RecoveryPhraseCheck?
    @State private var answers: [String] = []
    @State private var mismatch = false
    @FocusState private var focused: Int?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let check { checkStep(check) } else { wordsStep }
            }
            .padding(20)
        }
        .id(check == nil) // each step starts at its top
        .screenBackground()
        .navigationTitle("New wallet")
        .navigationBarTitleDisplayMode(.inline)
        // Back from the check shows the words again. The system's button would leave this screen,
        // and creating again makes another key than the one just written down.
        .navigationBarBackButtonHidden(check != nil)
        .toolbar {
            if check != nil {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button { showWords() } label: { Image(systemName: "chevron.backward") }
                        .accessibilityLabel("Show the words again")
                }
            }
        }
        .onAppear {
            guard info == nil else { return }
            do {
                let created = try wallet.createWallet()
                info = created
                words = try RandCore.recoveryPhrase(spendKey: created.spendKey).components(separatedBy: " ")
            } catch { self.error = error.localizedDescription }
        }
    }

    @ViewBuilder private var wordsStep: some View {
        Text("Your recovery phrase").font(.title).foregroundColor(Theme.textStrong)
        Text("These 24 words are the only copy of your wallet. Anyone who has them can spend your RAND; anyone who loses them loses the wallet. Write them down in order and keep them offline.")
            .font(.body15).foregroundColor(Theme.textSoft)
        if let info, !words.isEmpty {
            RecoveryWordsGrid(words: words)
            Card {
                CopyRow(label: "Your address", value: info.address)
            }
            Toggle(isOn: $saved) {
                Text("I have saved my recovery phrase somewhere safe").font(.body15).foregroundColor(Theme.text)
            }
            .tint(Theme.accent)
            PrimaryButton(title: "Continue", enabled: saved) {
                answers = Array(repeating: "", count: RecoveryPhraseCheck.asked)
                mismatch = false
                check = RecoveryPhraseCheck(wordCount: words.count)
            }
        }
        ErrorText(message: error)
    }

    @ViewBuilder private func checkStep(_ check: RecoveryPhraseCheck) -> some View {
        Text("Check your recovery phrase").font(.title).foregroundColor(Theme.textStrong)
        Text("Enter these words from your written copy.").font(.body15).foregroundColor(Theme.textSoft)
        ForEach(Array(check.positions.enumerated()), id: \.element) { i, position in
            VStack(alignment: .leading, spacing: 6) {
                Text("Word \(position + 1)").font(.caption12).foregroundColor(Theme.textMute)
                Field(placeholder: "Word \(position + 1)", text: $answers[i], mono: true, keyboard: .asciiCapable)
                    .focused($focused, equals: i)
                    .submitLabel(i + 1 < answers.count ? .next : .done)
                    .onSubmit { focused = i + 1 < answers.count ? i + 1 : nil }
            }
        }
        .onChange(of: answers) { _ in mismatch = false }
        if mismatch { ErrorText(message: String(localized: "That does not match. Check your written copy.")) }
        PrimaryButton(title: "Open my wallet", enabled: RecoveryPhraseCheck.complete(answers)) {
            guard check.passes(words: words, answers: answers) else { mismatch = true; return }
            settings.hasBackedUpKey = true
            auth.markUnlocked()
            onDone()
        }
        SecondaryButton(title: "Show the words again") { showWords() }
    }

    private func showWords() {
        focused = nil
        check = nil
        answers = []
        mismatch = false
    }
}

struct ImportWalletView: View {
    let onDone: () -> Void
    @EnvironmentObject var wallet: WalletService
    @EnvironmentObject var auth: AuthService
    @EnvironmentObject var settings: Settings
    @State private var input = ""
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Import a wallet").font(.title).foregroundColor(Theme.textStrong)
                Text("Enter your 24-word recovery phrase, your 64-character spend key, or the contents of a wallet.key.json from the rand command-line wallet.")
                    .font(.body15).foregroundColor(Theme.textSoft)
                SecretEditor(text: $input)
                    .frame(height: 140)
                    .padding(10).background(Theme.surface2)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.radiusMd, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd, style: .continuous).stroke(Theme.border, lineWidth: 1))
                ErrorText(message: error)
                PrimaryButton(title: "Import", enabled: !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) {
                    do {
                        _ = try wallet.importWallet(input)
                        settings.hasBackedUpKey = true
                        auth.markUnlocked()
                        onDone()
                    } catch { self.error = error.localizedDescription }
                }
            }
            .padding(20)
        }
        .screenBackground()
        .navigationTitle("Import")
        .navigationBarTitleDisplayMode(.inline)
    }
}
