<?php

namespace Patrickj\Contao\MjsBundle\Calculation;

use Doctrine\DBAL\Connection;
use Patrickj\Contao\MjsBundle\Import\ReplayAnalyzer;

/**
 * Rebuilds tl_patrickj_mjs_calc from the imported games: one snapshot per game, with running
 * totals per game type, in the same format as the manually entered tl_patrickj_mjs.
 *
 * Definitions (following the game's statistics screen):
 *  - place / negative rates, avg rank: over all counted games of the game type
 *  - per-round rates: over the rounds of counted games that have a replay
 *    win = own wins / rounds, deal-in = deal-ins / rounds, call = rounds with chi/pon/open kan / rounds,
 *    riichi = rounds with own riichi / rounds, tsumo = own tsumo wins / own wins
 *  - avgScore: average hand value of own wins (without honba and riichi sticks)
 *  - avgTurns: average turn of own wins (own discards before the win, +1 for tsumo)
 *  - maxHonba: most dealer repeats in a row
 *  - rank/exp: after the game (the next game's "before" value, or before + rank points for the latest)
 *  - play style (ATK/DEF/SPD/LUK): not calculated, the game's formula is unknown
 */
class SnapshotCalculator
{
    private const GAME_TABLE = 'tl_patrickj_mjs_game';
    private const ROUND_TABLE = 'tl_patrickj_mjs_round';
    private const TABLE = 'tl_patrickj_mjs_calc';

    // Mahjong Soul ranked mode ids => [room, game type], checked against the game's own match mode
    // table (res/config/lqc.lqbin, "desktop matchmode"). Other ids (events, casual, melee) are not ranked.
    private const MODES = [
        2 => ['bronze', 'east'], 3 => ['bronze', 'south'],
        5 => ['silver', 'east'], 6 => ['silver', 'south'],
        8 => ['gold', 'east'], 9 => ['gold', 'south'],
        11 => ['jade', 'east'], 12 => ['jade', 'south'],
        15 => ['throne', 'east'], 16 => ['throne', 'south'],
        17 => ['bronze', 'east3'], 18 => ['bronze', 'south3'],
        19 => ['silver', 'east3'], 20 => ['silver', 'south3'],
        21 => ['gold', 'east3'], 22 => ['gold', 'south3'],
        23 => ['jade', 'east3'], 24 => ['jade', 'south3'],
        25 => ['throne', 'east3'], 26 => ['throne', 'south3'],
    ];

    // Rank tier in level ids (1TTSS / 2TTSS); celestial (6+) has no option in tl_patrickj_mjs.rank
    private const TIERS = [1 => 'novice', 2 => 'adept', 3 => 'expert', 4 => 'master', 5 => 'saint'];

    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * @return int number of snapshots written
     */
    public function rebuild(int $accountId): int
    {
        $games = $this->connection->fetchAllAssociative(
            'SELECT id, uuid, startTime, endTime, modeId, playerCount, placement, point, pt, levelId, levelScore, players, replayTime'
            .' FROM '.self::GAME_TABLE.' WHERE accountId = ? ORDER BY startTime, id',
            [$accountId],
        );

        $roundsByGame = [];

        foreach ($this->connection->fetchAllAssociative(
            'SELECT r.* FROM '.self::ROUND_TABLE.' r INNER JOIN '.self::GAME_TABLE.' g ON g.id = r.pid'
            .' WHERE g.accountId = ? ORDER BY r.pid, r.roundIndex',
            [$accountId],
        ) as $round) {
            $roundsByGame[(int) $round['pid']][] = $round;
        }

        $levelsAfter = $this->levelsAfter($games);
        $totals = [];
        $rows = [];

        foreach ($games as $game) {
            $mode = self::MODES[(int) $game['modeId']] ?? null;

            if (null === $mode) {
                continue;
            }

            [$room, $gameType] = $mode;
            $t = &$totals[$gameType];
            $t ??= [
                'games' => 0, 'places' => [1 => 0, 0, 0, 0], 'negative' => 0, 'placeSum' => 0,
                'replayGames' => 0, 'rounds' => 0, 'wins' => 0, 'tsumoWins' => 0, 'dealIns' => 0,
                'called' => 0, 'riichi' => 0, 'winValueSum' => 0, 'winTurnSum' => 0, 'maxRepeats' => 0,
            ];

            $placement = (int) $game['placement'];
            ++$t['games'];
            ++$t['places'][$placement];
            $t['placeSum'] += $placement;
            $t['negative'] += (int) $game['point'] < 0 ? 1 : 0;

            if (null !== $game['replayTime'] && isset($roundsByGame[(int) $game['id']])) {
                ++$t['replayGames'];
                $this->addRounds($t, $roundsByGame[(int) $game['id']]);
            }

            $scores = array_column(json_decode($game['players'] ?? '[]', true) ?: [], 'point');
            [$levelId, $levelScore] = $levelsAfter[(int) $game['id']];

            $rows[] = [
                'tstamp' => time(),
                'accountId' => $accountId,
                'uuid' => $game['uuid'],
                'platform' => 'mahjong_soul',
                'date' => (int) $game['endTime'],
                'gameType' => $gameType,
                'rank' => $this->rankName($levelId),
                'exp' => $levelScore,
                'room' => $room,
                'recentResult' => $placement,
                'recentScore' => (string) $game['point'],
                'recentScoreFirst' => isset($scores[0]) ? (string) $scores[0] : null,
                'recentScoreSecond' => isset($scores[1]) ? (string) $scores[1] : null,
                'recentScoreThird' => isset($scores[2]) ? (string) $scores[2] : null,
                'recentScoreFourth' => isset($scores[3]) ? (string) $scores[3] : null,
                ...$this->placeRates($t['places'], $t['games']),
                'rateNegative' => $this->percent($t['negative'], $t['games']),
                'totalPlayed' => $t['games'],
                'avgScore' => $t['wins'] ? (int) round($t['winValueSum'] / $t['wins']) : null,
                'avgRank' => $this->decimal($t['placeSum'] / $t['games']),
                'maxHonba' => $t['replayGames'] ? $t['maxRepeats'] : null,
                'avgTurns' => $t['wins'] ? $this->decimal($t['winTurnSum'] / $t['wins']) : null,
                'rateWin' => $this->percent($t['wins'], $t['rounds']),
                'rateTsumo' => $this->percent($t['tsumoWins'], $t['wins']),
                'rateDealIn' => $this->percent($t['dealIns'], $t['rounds']),
                'rateCall' => $this->percent($t['called'], $t['rounds']),
                'rateRiichi' => $this->percent($t['riichi'], $t['rounds']),
                'replayGames' => $t['replayGames'],
                'rounds' => $t['rounds'],
            ];

            unset($t);
        }

        $this->connection->transactional(function (Connection $connection) use ($accountId, $rows): void {
            $connection->delete(self::TABLE, ['accountId' => $accountId]);

            foreach ($rows as $row) {
                // `rank` is a reserved word in MySQL 8, and insert() does not quote column names
                $quoted = [];

                foreach ($row as $column => $value) {
                    $quoted[$connection->quoteIdentifier($column)] = $value;
                }

                $connection->insert(self::TABLE, $quoted);
            }
        });

        return \count($rows);
    }

    /**
     * @return list<int> accounts that have imported games
     */
    public function accounts(): array
    {
        return array_map('intval', $this->connection->fetchFirstColumn('SELECT DISTINCT accountId FROM '.self::GAME_TABLE));
    }

    private function addRounds(array &$t, array $rounds): void
    {
        $repeats = 0;
        $previous = null;

        foreach ($rounds as $round) {
            $outcome = $round['outcome'];

            if ('' === $outcome) {
                continue; // replay ended mid-round
            }

            ++$t['rounds'];
            $t['called'] += '1' === $round['called'] ? 1 : 0;
            $t['riichi'] += '1' === $round['riichi'] ? 1 : 0;
            $t['dealIns'] += ReplayAnalyzer::OUTCOME_DEAL_IN === $outcome ? 1 : 0;

            if (ReplayAnalyzer::OUTCOME_WIN === $outcome) {
                $tsumo = '1' === $round['tsumo'];
                ++$t['wins'];
                $t['tsumoWins'] += $tsumo ? 1 : 0;
                $t['winValueSum'] += (int) $round['winValue'];
                $t['winTurnSum'] += (int) $round['discards'] + ($tsumo ? 1 : 0);
            }

            // A dealer repeat is a round with the same wind and hand number as the one before
            $key = $round['chang'].'-'.$round['ju'];
            $repeats = ('1' === $round['dealer'] && $key === $previous) ? $repeats + 1 : 0;
            $t['maxRepeats'] = max($t['maxRepeats'], $repeats);
            $previous = $key;
        }
    }

    /**
     * Game rows store the level before the game; the level after it is the next game's (same ladder),
     * or for the latest game the level before plus the rank point change.
     *
     * @return array<int, array{0: int, 1: int}>
     */
    private function levelsAfter(array $games): array
    {
        $after = [];
        $pendingByLadder = [];

        foreach ($games as $game) {
            $ladder = (int) $game['playerCount'];

            if (isset($pendingByLadder[$ladder])) {
                $after[$pendingByLadder[$ladder]] = [(int) $game['levelId'], (int) $game['levelScore']];
            }

            $pendingByLadder[$ladder] = (int) $game['id'];
            $after[(int) $game['id']] = [(int) $game['levelId'], max(0, (int) $game['levelScore'] + (int) $game['pt'])];
        }

        return $after;
    }

    private function rankName(int $levelId): ?string
    {
        $tier = intdiv($levelId, 100) % 100;
        $stars = $levelId % 100;

        if (!isset(self::TIERS[$tier]) || $stars < 1 || $stars > 3) {
            return null;
        }

        return self::TIERS[$tier].$stars;
    }

    /**
     * The client calculates place rates as differences of cumulative rates (3rd = top-3 rate - top-2 rate),
     * and the float error of that decides how exact halves are rounded: 99/352 = 28.125% shows as 28.13,
     * 9/32 = 28.125% as 28.12. Checked against every such case in the manually entered snapshots.
     *
     * @param array<int, int> $places
     *
     * @return array{rateFirst: string, rateSecond: string, rateThird: string, rateFourth: string}
     */
    private function placeRates(array $places, int $games): array
    {
        $rates = [];
        $cumulative = 0;
        $previous = 0.0;

        foreach (['rateFirst', 'rateSecond', 'rateThird', 'rateFourth'] as $i => $column) {
            $cumulative += $places[$i + 1];
            $current = $cumulative / $games;
            $rates[$column] = $this->decimal(($current - $previous) * 100);
            $previous = $current;
        }

        return $rates;
    }

    private function percent(int $part, int $total): ?string
    {
        return $total ? $this->decimal($part / $total * 100) : null;
    }

    /**
     * The client (Unity/C#) rounds half to even, e.g. 5/32 = 15.625% shows as 15.62.
     */
    private function decimal(float $value): string
    {
        return number_format(round($value, 2, PHP_ROUND_HALF_EVEN), 2, '.', '');
    }
}
