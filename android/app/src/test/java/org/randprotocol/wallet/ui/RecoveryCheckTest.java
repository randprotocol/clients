package org.randprotocol.wallet.ui;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.List;
import java.util.Random;

/** The three-word check a new wallet's owner passes before the wallet opens. */
public class RecoveryCheckTest {
    /** BIP-39's reference phrase for 32 bytes of 0x80. */
    private static final List<String> WORDS = RecoveryCheck.words(
            "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid "
            + "letter advice cage absurd amount doctor acoustic bless");

    private static boolean check(int[] positions, String... typed) {
        return RecoveryCheck.matches(WORDS, positions, typed);
    }

    @Test
    public void aPhraseIsItsWords() {
        assertEquals(24, WORDS.size());
        assertEquals("letter", WORDS.get(0));
        assertEquals("bless", WORDS.get(23));
        assertEquals(List.of("a", "b"), RecoveryCheck.words("  a \n b "));
        assertEquals(0, RecoveryCheck.words("").size());
        assertEquals(0, RecoveryCheck.words(null).size());
    }

    @Test
    public void everyPickIsThreeDifferentPositionsInOrderAndEveryPositionIsReachable() {
        boolean[] seen = new boolean[24];
        for (long seed = 0; seed < 2000; seed++) {
            int[] p = RecoveryCheck.pick(new Random(seed), 24, RecoveryCheck.ASKED);
            assertEquals(3, p.length);
            assertTrue(p[0] >= 0 && p[0] < p[1] && p[1] < p[2] && p[2] < 24);
            for (int i : p) seen[i] = true;
        }
        for (int i = 0; i < 24; i++) assertTrue("position " + i, seen[i]);
    }

    @Test
    public void aSeedDecidesThePick() {
        assertArrayEquals(RecoveryCheck.pick(new Random(7), 24, 3), RecoveryCheck.pick(new Random(7), 24, 3));
        assertArrayEquals(new int[] {0, 1}, RecoveryCheck.pick(new Random(7), 2, 3));
    }

    @Test
    public void theRightWordsMatchWhateverTheirCaseAndOuterSpaces() {
        assertTrue(check(new int[] {0, 6, 23}, "letter", "acoustic", "bless"));
        assertTrue(check(new int[] {0, 6, 23}, " Letter ", "ACOUSTIC", "bless\n"));
    }

    @Test
    public void anythingElseDoesNot() {
        int[] p = {0, 6, 23};
        assertFalse("one wrong", check(p, "letter", "acoustic", "avoid"));
        assertFalse("swapped", check(p, "acoustic", "letter", "bless"));
        assertFalse("empty", check(p, "letter", "", "bless"));
        assertFalse("a prefix", check(p, "lett", "acoustic", "bless"));
        assertFalse("two words in one field", check(p, "letter advice", "acoustic", "bless"));
        assertFalse("null", check(p, "letter", null, "bless"));
        assertFalse("too few", check(p, "letter", "acoustic"));
        assertFalse("nothing asked", check(new int[0]));
        assertFalse("out of range", check(new int[] {0, 6, 24}, "letter", "acoustic", "bless"));
    }
}
