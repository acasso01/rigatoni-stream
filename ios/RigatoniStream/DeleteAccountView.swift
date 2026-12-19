import SwiftUI

struct DeleteAccountView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var email = ""
    @State private var confirmation = ""
    @State private var submitted = false

    private var canSubmit: Bool {
        guard let expected = model.account.session?.user.email, !expected.isEmpty else { return false }
        return email.trimmingCharacters(in: .whitespacesAndNewlines).caseInsensitiveCompare(expected) == .orderedSame
            && confirmation.trimmingCharacters(in: .whitespacesAndNewlines) == "DELETE"
            && !model.busy
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Permanently delete your Ant Streams account and synced data. This cannot be undone. Providers saved only on this device will remain.")
                    TextField("Account email", text: $email)
                    TextField("Type DELETE", text: $confirmation)
                } header: {
                    Text("Confirm account deletion")
                }
                Section {
                    Button("Submit deletion request", role: .destructive) {
                        guard canSubmit else { return }
                        Task {
                            await model.deleteAccount()
                            if !model.signedIn {
                                submitted = true
                            }
                        }
                    }.disabled(!canSubmit || submitted)
                    if submitted {
                        Text("Your account has been permanently deleted.")
                    } else if !model.notice.isEmpty {
                        Text(model.notice)
                    }
                }
            }
            .navigationTitle("Delete account")
            .toolbar {
                Button(submitted ? "Done" : "Cancel") { dismiss() }.disabled(model.busy)
            }
        }
        .interactiveDismissDisabled(model.busy)
    }
}
