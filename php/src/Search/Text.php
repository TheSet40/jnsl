<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * A string as units (code points, a letter and its combining marks composed), each with its place in the string.
 *
 * @internal
 */
final class Text
{
    /**
     * @param int[] $raw The units as written.
     * @param int[] $folded The units folded (case).
     * @param int[] $offsets Where each unit starts in the string, in bytes; one more entry for the end. Empty when
     *     the text was decoded without them.
     */
    public function __construct(
        public array $raw,
        public array $folded,
        public array $offsets,
    ) {
    }
}
