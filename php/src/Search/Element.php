<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * One step of a pattern: a written character, optional whitespace, a wildcard, an exclusion or an anchor.
 *
 * @internal
 */
final class Element
{
    /** @var int[][] KIND_CHAR: the alternatives, tried in order; each is folded code points or ANY_WHITESPACE, and may be empty. */
    public array $alternatives = [];

    /** @var Element[] KIND_NOT_AFTER: what must not match anywhere from here on. */
    public array $excluded = [];

    /** The piece this element begins, or -1. */
    public int $piece = -1;

    public function __construct(
        public int $kind,
    ) {
    }
}
