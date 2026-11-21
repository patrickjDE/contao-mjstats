<?php

use Contao\DC_Table;

/*
 * One row per round of an imported replay, from the importing account's seat (see ReplayAnalyzer).
 * Data only, no backend module: rows are rebuilt by the import and by `mjs:recalculate --replays`.
 */
$GLOBALS['TL_DCA']['tl_patrickj_mjs_round'] = [
    'config' => [
        'dataContainer' => DC_Table::class,
        'ptable'        => 'tl_patrickj_mjs_game',
        'closed'        => true,
        'notEditable'   => true,
        'sql'           => [
            'keys' => [
                'id'             => 'primary',
                'pid,roundIndex' => 'unique',
            ],
        ],
    ],

    'fields' => [
        'id'         => [
            'sql' => "int(10) unsigned NOT NULL auto_increment",
        ],
        'pid'        => [
            'sql' => "int(10) unsigned NOT NULL default 0",
        ],
        'tstamp'     => [
            'sql' => "int(10) unsigned NOT NULL default 0",
        ],
        'roundIndex' => [
            'sql' => "smallint(5) unsigned NOT NULL default 0",
        ],
        // Round wind (0 = East), hand number (0-3, also the dealer's seat) and honba
        'chang'      => [
            'sql' => "tinyint(1) unsigned NOT NULL default 0",
        ],
        'ju'         => [
            'sql' => "tinyint(1) unsigned NOT NULL default 0",
        ],
        'ben'        => [
            'sql' => "tinyint(3) unsigned NOT NULL default 0",
        ],
        'dealer'     => [
            'sql' => "char(1) NOT NULL default ''",
        ],
        'startScore' => [
            'sql' => "int(10) NOT NULL default 0",
        ],
        'endScore'   => [
            'sql' => "int(10) NULL",
        ],
        // win, dealIn, otherWin, draw, abortive (empty if the replay ended mid-round)
        'outcome'    => [
            'sql' => "varchar(10) NOT NULL default ''",
        ],
        // The round ended in a tsumo (own or someone else's)
        'tsumo'      => [
            'sql' => "char(1) NOT NULL default ''",
        ],
        'riichi'     => [
            'sql' => "char(1) NOT NULL default ''",
        ],
        // Chi, pon or open kan
        'called'     => [
            'sql' => "char(1) NOT NULL default ''",
        ],
        'discards'   => [
            'sql' => "tinyint(3) unsigned NOT NULL default 0",
        ],
        // Own win only: hand value without honba/riichi sticks, han, fu
        'winValue'   => [
            'sql' => "int(10) unsigned NULL",
        ],
        'han'        => [
            'sql' => "tinyint(3) unsigned NULL",
        ],
        'fu'         => [
            'sql' => "tinyint(3) unsigned NULL",
        ],
        'yakuman'    => [
            'sql' => "char(1) NOT NULL default ''",
        ],
    ],
];
