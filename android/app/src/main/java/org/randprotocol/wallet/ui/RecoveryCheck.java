package org.randprotocol.wallet.ui;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Random;

/** The "which words did you write down?" check of a new wallet's recovery phrase: no Android, no state. */
final class RecoveryCheck {
    private RecoveryCheck() {}

    /** How many words the check asks for. */
    static final int ASKED = 3;

    static List<String> words(String phrase) {
        String s = phrase == null ? "" : phrase.trim();
        return s.isEmpty() ? new ArrayList<>() : Arrays.asList(s.split("\\s+"));
    }

    /** {@code count} different positions (0-based, ascending) out of {@code total}. */
    static int[] pick(Random random, int total, int count) {
        List<Integer> pool = new ArrayList<>();
        for (int i = 0; i < total; i++) pool.add(i);
        int[] out = new int[Math.min(count, total)];
        for (int i = 0; i < out.length; i++) out[i] = pool.remove(random.nextInt(pool.size()));
        Arrays.sort(out);
        return out;
    }

    /** Whether every {@code typed[i]} is the word at {@code positions[i]}; case and outer spaces do not matter. */
    static boolean matches(List<String> words, int[] positions, String[] typed) {
        if (positions.length == 0 || positions.length != typed.length) return false;
        for (int i = 0; i < positions.length; i++) {
            if (positions[i] < 0 || positions[i] >= words.size() || typed[i] == null) return false;
            if (!typed[i].trim().toLowerCase(Locale.ROOT).equals(words.get(positions[i]))) return false;
        }
        return true;
    }
}
