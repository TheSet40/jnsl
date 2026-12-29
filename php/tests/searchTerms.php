<?php

// "a|b" terms for SQL: php php/tests/searchTerms.php

require __DIR__ . "/../src/Search/SearchTerms.php";

use Jnsl\Search\SearchTerms;

$checks = 0;
function check(bool $condition, string $message): void
{
    global $checks;
    if (!$condition) {
        fwrite(STDERR, "FAIL $message\n");
        exit(1);
    }
    $checks++;
}

check(SearchTerms::split(" a | b |a|| ") === ["a", "b"], "trimmed parts without empty or repeated ones");
check(SearchTerms::split(null) === [] && SearchTerms::split(" | ") === [], "an empty search has no terms");
check(count(SearchTerms::split(implode("|", range(1, 30)))) === 30, "every part is kept without a limit");
check(SearchTerms::split("a||a|b|c", 2) === ["a", "b"], "a limit keeps the first parts");
check(SearchTerms::split("1037") === ["1037"], "a search without | is one term");
check(SearchTerms::likeSql(["code", "name"], ["a", "b"]) === ["(code LIKE ? OR name LIKE ? OR code LIKE ? OR name LIKE ?)", ["%a%", "%a%", "%b%", "%b%"]], "every column against every term");
check(SearchTerms::likeSql(["code"], []) === ["1=1", []] && SearchTerms::likeSql([], ["a"]) === ["1=1", []], "nothing to search is always true");
check(SearchTerms::likeSql(["name"], ["50%"]) === ["(name LIKE ?)", ["%50%%"]], "% and _ keep their LIKE meaning");

echo "$checks checks passed.\n";
