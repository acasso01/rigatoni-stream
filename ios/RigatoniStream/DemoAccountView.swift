import SwiftUI

/// Local sample account. Never authenticates against or deletes a production user.
@MainActor final class DemoAccount: ObservableObject {
    static let email = "reviewer@example.com"
    @Published var signedIn = false
    @Published private(set) var filledEmail = ""
    private var filledPassword = ""

    func signIn() {
        filledEmail = Self.email
        filledPassword = "demo-preview"
        guard filledEmail == Self.email, !filledPassword.isEmpty else { return }
        signedIn = true
        filledPassword = ""
    }
}

struct DemoAccountView: View {
    @ObservedObject var account: DemoAccount
    @Environment(\.dismiss) private var dismiss
    @State private var email = ""
    @State private var password = ""
    @State private var confirmation = ""
    @State private var deleted = false

    var body: some View {
        NavigationStack {
            Form {
                if deleted {
                    Text("Demo account deleted successfully.")
                } else if account.signedIn {
                    Section("Demo account") {
                        Text("Signed in as \(account.filledEmail)")
                        Text("This demo account is local to the device.")
                    }
                    Section("Delete account") {
                        TextField("Account email", text: $email)
                        TextField("Type DELETE", text: $confirmation)
                        Button("Submit deletion", role: .destructive) {
                            guard matches else { return }
                            account.signedIn = false
                            deleted = true
                        }.disabled(!matches)
                    }
                } else {
                    Section("Demo sign in") {
                        TextField("Email", text: $email)
                        SecureField("Password", text: $password)
                        Button("Sign in") {
                            email = DemoAccount.email
                            password = ""
                            account.signedIn = true
                            email = ""
                        }
                    }
                }
            }
            .navigationTitle("Demo account")
            .toolbar { Button("Done") { dismiss() } }
            .onAppear {
                if !account.signedIn && !deleted {
                    email = DemoAccount.email
                    password = "demo-preview"
                }
            }
        }
    }

    private var matches: Bool {
        email.trimmingCharacters(in: .whitespacesAndNewlines).caseInsensitiveCompare(DemoAccount.email) == .orderedSame
            && confirmation.trimmingCharacters(in: .whitespacesAndNewlines) == "DELETE"
    }
}
