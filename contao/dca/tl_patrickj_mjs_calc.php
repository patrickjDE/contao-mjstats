<?php

use Contao\Controller;

/*
 * Same structure as tl_patrickj_mjs, but filled by SnapshotCalculator from the imported games,
 * so the calculated snapshots can be compared with the manually entered ones.
 * Read-only: the table is rebuilt after every import and by `mjs:recalculate`.
 */
Controller::loadDataContainer('tl_patrickj_mjs');

$GLOBALS['TL_DCA']['tl_patrickj_mjs_calc'] = $GLOBALS['TL_DCA']['tl_patrickj_mjs'];
$dca = &$GLOBALS['TL_DCA']['tl_patrickj_mjs_calc'];

// No input, so none of the manual-entry validation
unset($dca['config']['onbeforesubmit_callback'], $dca['config']['enableVersioning']);

foreach ($dca['fields'] as &$field) {
    unset($field['save_callback']);
}

unset($field);

$dca['config']['closed'] = true;
$dca['config']['notEditable'] = true;
$dca['config']['notCopyable'] = true;
$dca['config']['sql']['keys']['accountId,gameType'] = 'index';
$dca['list']['global_operations'] = [];
$dca['list']['operations'] = [
    'show',
];

$dca['fields'] += [
    'accountId'   => [
        'filter' => true,
        'sql'    => "int(10) unsigned NOT NULL default 0",
    ],
    // The game this snapshot was taken after
    'uuid'        => [
        'search' => true,
        'sql'    => "varchar(64) NOT NULL default ''",
    ],
    // How many of the counted games had a replay, and their rounds: the base of all per-round rates
    'replayGames' => [
        'sql' => "int(10) unsigned NOT NULL default 0",
    ],
    'rounds'      => [
        'sql' => "int(10) unsigned NOT NULL default 0",
    ],
];

$dca['list']['label']['fields'][] = 'replayGames';

unset($dca);
