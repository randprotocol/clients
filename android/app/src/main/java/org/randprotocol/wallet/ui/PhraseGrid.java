package org.randprotocol.wallet.ui;

import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.view.LayoutInflater;
import android.widget.GridLayout;
import android.widget.TextView;

import org.randprotocol.wallet.R;

import java.util.List;
import java.util.Locale;

/**
 * Paints a recovery phrase into {@code view_phrase.xml}'s grid: numbered, two columns, read left
 * to right (1 2 / 3 4 …) in every language, since the words are always English. The words are not
 * selectable, so nothing here puts them on the clipboard. The window must be FLAG_SECURE.
 */
final class PhraseGrid {
    private PhraseGrid() {}

    static void fill(GridLayout grid, List<String> words) {
        grid.removeAllViews();
        LayoutInflater inflater = LayoutInflater.from(grid.getContext());
        for (int i = 0; i < words.size(); i++) {
            TextView cell = (TextView) inflater.inflate(R.layout.item_phrase_word, grid, false);
            String number = String.format(Locale.ROOT, "%2d", i + 1);
            SpannableString text = new SpannableString(number + "  " + words.get(i));
            text.setSpan(new ForegroundColorSpan(grid.getContext().getColor(R.color.text_mute)), 0, number.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            cell.setText(text);
            grid.addView(cell);
        }
    }
}
