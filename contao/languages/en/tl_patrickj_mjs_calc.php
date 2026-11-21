<?php

use Contao\System;

System::loadLanguageFile('tl_patrickj_mjs');

$GLOBALS['TL_LANG']['tl_patrickj_mjs_calc'] = [
    'accountId'   => ['Account'],
    'uuid'        => ['Game ID', 'The game this snapshot was taken after.'],
    'replayGames' => ['Replays', 'Counted games with an imported replay. All per-round rates are based on these.'],
    'rounds'      => ['Rounds', 'Rounds in the counted replays.'],
] + ($GLOBALS['TL_LANG']['tl_patrickj_mjs'] ?? []);
