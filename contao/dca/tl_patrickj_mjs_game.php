<?php

use Contao\DataContainer;
use Contao\DC_Table;

/*
 * Games imported by userscripts/mjs-sync.user.js via /_mjs/import (see GameImporter).
 * Read-only in the backend: rows are only created and updated by the import.
 */
$GLOBALS['TL_DCA']['tl_patrickj_mjs_game'] = [
    'config' => [
        'dataContainer' => DC_Table::class,
        'closed'        => true,
        'notEditable'   => true,
        'notCopyable'   => true,
        'sql'           => [
            'keys' => [
                'id'                  => 'primary',
                'uuid'                => 'unique',
                'accountId,startTime' => 'index',
            ],
        ],
    ],
    'list'   => [
        'sorting'    => [
            'mode'        => DataContainer::MODE_SORTED,
            'fields'      => ['startTime'],
            'flag'        => DataContainer::SORT_DAY_DESC,
            'panelLayout' => 'filter;search,limit',
        ],
        'label'      => [
            'fields'      => ['startTime', 'modeId', 'placement', 'point', 'pt', 'riichi', 'ron', 'tsumo', 'dealIn', 'replayTime'],
            'showColumns' => true,
        ],
        'operations' => [
            'show',
            'delete',
        ],
    ],

    'fields' => [
        'id'          => [
            'sql' => "int(10) unsigned NOT NULL auto_increment",
        ],
        'tstamp'      => [
            'sql' => "int(10) unsigned NOT NULL default 0",
        ],
        'uuid'        => [
            'search' => true,
            'sql'    => "varchar(64) NOT NULL default ''",
        ],
        'accountId'   => [
            'filter' => true,
            'sql'    => "int(10) unsigned NOT NULL default 0",
        ],
        'startTime'   => [
            'flag' => DataContainer::SORT_DAY_DESC,
            'eval' => ['rgxp' => 'datim'],
            'sql'  => "int(10) unsigned NOT NULL default 0",
        ],
        'endTime'     => [
            'eval' => ['rgxp' => 'datim'],
            'sql'  => "int(10) unsigned NOT NULL default 0",
        ],
        'modeId'      => [
            'filter' => true,
            'sql'    => "smallint(5) unsigned NOT NULL default 0",
        ],
        'playerCount' => [
            'filter' => true,
            'sql'    => "tinyint(1) unsigned NOT NULL default 0",
        ],
        'placement'   => [
            'filter' => true,
            'sql'    => "tinyint(1) unsigned NOT NULL default 0",
        ],
        'point'       => [
            'sql' => "int(10) NOT NULL default 0",
        ],
        'pt'          => [
            'sql' => "int(10) NOT NULL default 0",
        ],
        'levelId'     => [
            'filter' => true,
            'sql'    => "int(10) unsigned NOT NULL default 0",
        ],
        'levelScore'  => [
            'sql' => "int(10) unsigned NOT NULL default 0",
        ],
        // From the game list entry only (NULL if just the replay was imported so far)
        'riichi'      => [
            'sql' => "tinyint(3) unsigned NULL",
        ],
        'ron'         => [
            'sql' => "tinyint(3) unsigned NULL",
        ],
        'tsumo'       => [
            'sql' => "tinyint(3) unsigned NULL",
        ],
        'dealIn'      => [
            'sql' => "tinyint(3) unsigned NULL",
        ],
        // All players, normalized, ordered by placement (JSON)
        'players'     => [
            'eval' => ['doNotShow' => true],
            'sql'  => "text NULL",
        ],
        // Raw game list entry (JSON)
        'entry'       => [
            'eval' => ['doNotShow' => true],
            'sql'  => "mediumtext NULL",
        ],
        // Replay head (JSON) and full decoded log (gzipped JSON)
        'replayHead'  => [
            'eval' => ['doNotShow' => true],
            'sql'  => "mediumtext NULL",
        ],
        'replay'      => [
            'eval' => ['doNotShow' => true],
            'sql'  => "mediumblob NULL",
        ],
        'replayTime'  => [
            'eval' => ['rgxp' => 'datim'],
            'sql'  => "int(10) unsigned NULL",
        ],
    ],
];
