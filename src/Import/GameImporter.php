<?php

namespace Patrickj\Contao\MjsBundle\Import;

use Doctrine\DBAL\ArrayParameterType;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\ParameterType;

/**
 * Stores Mahjong Soul games as captured by userscripts/mjs-sync.user.js.
 *
 * Two sources fill the same row (keyed by the game uuid):
 *  - a game list entry (fetchNextGameRecordList): all players incl. riichi/ron/tsumo/deal-in counts
 *  - a replay (fetchGameRecord): head + full decoded log, stored gzipped
 * The list entry is preferred for the player columns because it has the action counts;
 * a replay only fills them if no list entry has been stored for that game yet.
 * Each imported replay is also broken down into tl_patrickj_mjs_round rows (see ReplayAnalyzer).
 */
class GameImporter
{
    private const TABLE = 'tl_patrickj_mjs_game';
    private const ROUND_TABLE = 'tl_patrickj_mjs_round';

    public function __construct(
        private readonly Connection $connection,
        private readonly ReplayAnalyzer $analyzer,
    ) {
    }

    /**
     * @return string the stored game uuid
     */
    public function importListEntry(array $entry, int $accountId): string
    {
        $uuid = $this->validUuid($entry['uuid'] ?? null);
        $players = $this->sortByRank(array_map(fn (array $p): array => [
            'seat' => (int) ($p['seat'] ?? 0),
            'accountId' => (int) ($p['account_id'] ?? 0),
            'nickname' => (string) ($p['nickname'] ?? ''),
            'rank' => (int) ($p['rank'] ?? 0),
            'point' => (int) ($p['point'] ?? 0),
            'pt' => (int) ($p['pt'] ?? 0),
            'level' => $p['level'] ?? null,
            'level3' => $p['level3'] ?? null,
            'riichi' => (int) ($p['action_liqi'] ?? 0),
            'ron' => (int) ($p['action_rong'] ?? 0),
            'tsumo' => (int) ($p['action_zimo'] ?? 0),
            'dealIn' => (int) ($p['action_chong'] ?? 0),
            'maxHuType' => (int) ($p['max_hu_type'] ?? 0),
        ], $entry['players'] ?? []));

        $data = [
            'startTime' => (int) ($entry['start_time'] ?? 0),
            'endTime' => (int) ($entry['end_time'] ?? 0),
            'modeId' => (int) ($entry['subtag'] ?? 0),
            'playerCount' => \count($players),
            'players' => json_encode($players, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE),
            'entry' => json_encode($entry, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE),
        ] + $this->ownColumns($players, $accountId, true);

        $this->upsert($uuid, $accountId, $data);

        return $uuid;
    }

    /**
     * @return string the stored game uuid
     */
    public function importReplay(array $replay, int $accountId): string
    {
        $head = $replay['head'] ?? null;
        $log = $replay['data'] ?? null;

        if (!\is_array($head) || !\is_array($log)) {
            throw new \InvalidArgumentException('replay needs head and data');
        }

        $uuid = $this->validUuid($head['uuid'] ?? null);

        if (isset($replay['uuid']) && $replay['uuid'] !== $uuid) {
            throw new \InvalidArgumentException('replay uuid does not match head uuid');
        }

        $data = [
            'replayHead' => json_encode($head, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE),
            'replay' => gzencode(json_encode($log, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE), 9),
            'replayTime' => time(),
        ];

        $hasEntry = (bool) $this->connection->fetchOne(
            'SELECT 1 FROM '.self::TABLE.' WHERE uuid = ? AND entry IS NOT NULL',
            [$uuid],
        );

        if (!$hasEntry) {
            $players = $this->playersFromHead($head);
            $data += [
                'startTime' => (int) ($head['start_time'] ?? 0),
                'endTime' => (int) ($head['end_time'] ?? 0),
                'modeId' => (int) ($head['config']['meta']['mode_id'] ?? 0),
                'playerCount' => \count($players),
                'players' => json_encode($players, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE),
            ] + $this->ownColumns($players, $accountId, false);
        }

        $gameId = $this->upsert($uuid, $accountId, $data);
        $this->storeRounds($gameId, $head, $log, $accountId);

        return $uuid;
    }

    /**
     * @param list<int> $modeIds
     *
     * @return list<string> uuids of the account's games in these modes that have no replay yet, newest first
     */
    public function gamesWithoutReplay(int $accountId, array $modeIds): array
    {
        return $this->connection->fetchFirstColumn(
            'SELECT uuid FROM '.self::TABLE.' WHERE accountId = ? AND replayTime IS NULL AND modeId IN (?) ORDER BY startTime DESC',
            [$accountId, $modeIds],
            [ParameterType::INTEGER, ArrayParameterType::INTEGER],
        );
    }

    /**
     * Rebuilds the round rows of every game from its stored replay, e.g. after ReplayAnalyzer changed.
     *
     * @return int number of games analyzed
     */
    public function reanalyzeReplays(): int
    {
        $count = 0;
        $result = $this->connection->executeQuery(
            'SELECT id, accountId, replayHead, replay FROM '.self::TABLE.' WHERE replay IS NOT NULL',
        );

        foreach ($result->iterateAssociative() as $game) {
            $head = json_decode($game['replayHead'], true, 512, JSON_THROW_ON_ERROR);
            $log = json_decode(gzdecode($game['replay']), true, 512, JSON_THROW_ON_ERROR);
            $this->storeRounds((int) $game['id'], $head, $log, (int) $game['accountId']);
            ++$count;
        }

        return $count;
    }

    private function storeRounds(int $gameId, array $head, array $log, int $accountId): void
    {
        $seat = null;

        foreach ($head['accounts'] ?? [] as $account) {
            if ((int) ($account['account_id'] ?? 0) === $accountId) {
                $seat = (int) ($account['seat'] ?? 0);
                break;
            }
        }

        if (null === $seat) {
            throw new \InvalidArgumentException("account $accountId did not play in this game");
        }

        $rounds = $this->analyzer->analyze($log, $seat);

        $this->connection->transactional(function (Connection $connection) use ($gameId, $rounds): void {
            $connection->delete(self::ROUND_TABLE, ['pid' => $gameId]);

            foreach ($rounds as $round) {
                $connection->insert(self::ROUND_TABLE, [
                    'pid' => $gameId,
                    'tstamp' => time(),
                    'roundIndex' => $round['roundIndex'],
                    'chang' => $round['chang'],
                    'ju' => $round['ju'],
                    'ben' => $round['ben'],
                    'dealer' => $round['dealer'] ? '1' : '',
                    'startScore' => $round['startScore'],
                    'endScore' => $round['endScore'],
                    'outcome' => $round['outcome'] ?? '',
                    'tsumo' => $round['tsumo'] ? '1' : '',
                    'riichi' => $round['riichi'] ? '1' : '',
                    'called' => $round['called'] ? '1' : '',
                    'discards' => $round['discards'],
                    'winValue' => $round['winValue'],
                    'han' => $round['han'],
                    'fu' => $round['fu'],
                    'yakuman' => $round['yakuman'] ? '1' : '',
                ]);
            }
        });
    }

    /**
     * The replay head has accounts (by seat) and results (ordered by placement) separately.
     */
    private function playersFromHead(array $head): array
    {
        $accounts = [];

        foreach ($head['accounts'] ?? [] as $account) {
            $accounts[(int) ($account['seat'] ?? 0)] = $account;
        }

        $players = [];

        foreach ($head['result']['players'] ?? [] as $i => $result) {
            $seat = (int) ($result['seat'] ?? 0);
            $account = $accounts[$seat] ?? [];
            $players[] = [
                'seat' => $seat,
                'accountId' => (int) ($account['account_id'] ?? 0),
                'nickname' => (string) ($account['nickname'] ?? ''),
                'rank' => $i + 1,
                'point' => (int) ($result['part_point_1'] ?? 0),
                'pt' => (int) ($result['grading_score'] ?? 0),
                'level' => $account['level'] ?? null,
                'level3' => $account['level3'] ?? null,
            ];
        }

        return $players;
    }

    /**
     * Columns for the syncing account's own result in this game.
     */
    private function ownColumns(array $players, int $accountId, bool $withActions): array
    {
        $own = null;

        foreach ($players as $player) {
            if ($player['accountId'] === $accountId) {
                $own = $player;
                break;
            }
        }

        if (null === $own) {
            throw new \InvalidArgumentException("account $accountId did not play in this game");
        }

        // 3-player games have their own rank ladder
        $level = (3 === \count($players) ? $own['level3'] : $own['level']) ?? [];

        $columns = [
            'placement' => $own['rank'],
            'point' => $own['point'],
            'pt' => $own['pt'],
            'levelId' => (int) ($level['id'] ?? 0),
            'levelScore' => (int) ($level['score'] ?? 0),
        ];

        if ($withActions) {
            $columns += [
                'riichi' => $own['riichi'],
                'ron' => $own['ron'],
                'tsumo' => $own['tsumo'],
                'dealIn' => $own['dealIn'],
            ];
        }

        return $columns;
    }

    private function sortByRank(array $players): array
    {
        usort($players, static fn (array $a, array $b): int => $a['rank'] <=> $b['rank']);

        return $players;
    }

    private function validUuid(mixed $uuid): string
    {
        if (!\is_string($uuid) || !preg_match('/^[0-9a-z-]{10,64}$/i', $uuid)) {
            throw new \InvalidArgumentException('invalid game uuid');
        }

        return $uuid;
    }

    /**
     * @return int the game id
     */
    private function upsert(string $uuid, int $accountId, array $data): int
    {
        $data['tstamp'] = time();
        $data['accountId'] = $accountId;
        $types = isset($data['replay']) ? ['replay' => ParameterType::LARGE_OBJECT] : [];

        $id = $this->connection->fetchOne('SELECT id FROM '.self::TABLE.' WHERE uuid = ?', [$uuid]);

        if (false !== $id) {
            $this->connection->update(self::TABLE, $data, ['id' => $id], $types);

            return (int) $id;
        }

        $this->connection->insert(self::TABLE, ['uuid' => $uuid] + $data, $types);

        return (int) $this->connection->lastInsertId();
    }
}
