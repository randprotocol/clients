package org.randprotocol.wallet.ui;

import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;

import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;

import com.google.android.material.textfield.TextInputLayout;

import org.json.JSONObject;
import org.randprotocol.wallet.R;
import org.randprotocol.wallet.core.CoreException;
import org.randprotocol.wallet.databinding.ActivityCreateBinding;
import org.randprotocol.wallet.security.Unlock;

import java.security.SecureRandom;
import java.util.List;

/**
 * Shows the fresh wallet's 24-word recovery phrase, then asks for three of the words back before
 * the wallet opens. The key is in the vault before the words are shown, so an app killed on
 * either step loses nothing: the wallet opens behind the lock screen, and Settings shows the
 * phrase again.
 */
public class CreateWalletActivity extends BaseActivity {
    /** The positions being asked for; saved over a rotation (positions only, never a word). */
    private static final String ASKED = "asked";

    private ActivityCreateBinding b;
    private List<String> words;
    /** 0-based positions while the check is on screen, null while the words are. */
    private int[] asked;
    private OnBackPressedCallback backToWords;

    @Override
    protected boolean requiresUnlock() {
        return false;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // The recovery phrase is on screen: keep it out of screenshots and the recents thumbnail.
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        b = ActivityCreateBinding.inflate(getLayoutInflater());
        setContentView(b.getRoot());

        try {
            JSONObject info = wallet().hasWallet() ? wallet().walletInfo() : wallet().createWallet();
            words = RecoveryCheck.words(wallet().recoveryPhrase());
            b.address.setText(info.optString("address"));
        } catch (CoreException e) {
            toast(getString(R.string.error_generic, e.getLocalizedMessage()));
            finish();
            return;
        }
        PhraseGrid.fill(b.phrase.words, words);

        b.saved.setOnCheckedChangeListener((cb, checked) -> b.next.setEnabled(checked));
        // New positions each time: going back to read three known words would prove nothing.
        b.next.setOnClickListener(v -> showCheck(RecoveryCheck.pick(new SecureRandom(), words.size(), RecoveryCheck.ASKED)));
        b.showWords.setOnClickListener(v -> showWords());
        b.confirm.setOnClickListener(v -> confirm());
        b.word3.setOnEditorActionListener((v, action, event) -> {
            if (action != EditorInfo.IME_ACTION_DONE) return false;
            confirm();
            return true;
        });
        backToWords = new OnBackPressedCallback(false) {
            @Override
            public void handleOnBackPressed() {
                showWords();
            }
        };
        getOnBackPressedDispatcher().addCallback(this, backToWords);

        int[] saved = savedInstanceState == null ? null : savedInstanceState.getIntArray(ASKED);
        if (saved != null && saved.length == RecoveryCheck.ASKED) showCheck(saved);
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle out) {
        super.onSaveInstanceState(out);
        out.putIntArray(ASKED, asked);
    }

    private void showCheck(int[] positions) {
        asked = positions;
        EditText[] fields = fields();
        TextInputLayout[] labels = {b.wordLayout1, b.wordLayout2, b.wordLayout3};
        for (int i = 0; i < fields.length; i++) {
            labels[i].setHint(getString(R.string.create_check_word, String.valueOf(positions[i] + 1)));
            fields[i].setText("");
        }
        b.checkError.setText("");
        b.stepWords.setVisibility(View.GONE);
        b.stepCheck.setVisibility(View.VISIBLE);
        b.getRoot().scrollTo(0, 0);
        fields[0].requestFocus();
        backToWords.setEnabled(true);
    }

    private void showWords() {
        asked = null;
        for (EditText f : fields()) f.setText("");
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(b.getRoot().getWindowToken(), 0);
        b.stepCheck.setVisibility(View.GONE);
        b.stepWords.setVisibility(View.VISIBLE);
        b.getRoot().scrollTo(0, 0);
        backToWords.setEnabled(false);
    }

    private void confirm() {
        if (asked == null) return;
        EditText[] fields = fields();
        String[] typed = new String[fields.length];
        for (int i = 0; i < fields.length; i++) typed[i] = String.valueOf(fields[i].getText());
        if (!RecoveryCheck.matches(words, asked, typed)) {
            b.checkError.setText(R.string.create_check_mismatch);
            return;
        }
        wallet().prefs().setBackedUp(true);
        Unlock.markUnlocked();
        startActivity(new Intent(this, HomeActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK | Intent.FLAG_ACTIVITY_NEW_TASK));
        finish();
    }

    private EditText[] fields() {
        return new EditText[] {b.word1, b.word2, b.word3};
    }
}
