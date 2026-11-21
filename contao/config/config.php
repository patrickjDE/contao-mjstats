<?php

use Patrickj\Contao\MjsBundle\Model\MjsModel;

$GLOBALS['BE_MOD']['content']['patrickj_mjs'] = [
    'tables' => [
        'tl_patrickj_mjs',
    ],
];
$GLOBALS['BE_MOD']['content']['patrickj_mjs_calc'] = [
    'tables' => [
        'tl_patrickj_mjs_calc',
    ],
];
$GLOBALS['BE_MOD']['content']['patrickj_mjs_games'] = [
    'tables' => [
        'tl_patrickj_mjs_game',
    ],
];
$GLOBALS['TL_MODELS']['tl_patrickj_mjs'] = MjsModel::class;
