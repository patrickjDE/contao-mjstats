<?php

namespace Patrickj\Contao\MjsBundle\Import;

/**
 * Turns a decoded replay (GameDetailRecords) into one summary per round, seen from one seat.
 *
 * The decoder omits fields that have their default value, so a missing seat/chang/ju/zimo means 0/false.
 */
class ReplayAnalyzer
{
    public const OUTCOME_WIN = 'win';
    public const OUTCOME_DEAL_IN = 'dealIn';
    public const OUTCOME_OTHER_WIN = 'otherWin';
    public const OUTCOME_DRAW = 'draw';
    public const OUTCOME_ABORTIVE = 'abortive';

    // RecordAnGangAddGang types; a closed kan does not open the hand
    private const KAN_CLOSED = 3;

    /**
     * @return list<array{roundIndex: int, chang: int, ju: int, ben: int, dealer: bool, startScore: int, endScore: int|null, outcome: string|null, tsumo: bool, riichi: bool, called: bool, discards: int, winValue: int|null, han: int|null, fu: int|null, yakuman: bool}>
     */
    public function analyze(array $log, int $seat): array
    {
        $rounds = [];
        $round = null;

        foreach ($this->records($log) as $record) {
            $type = substr((string) ($record['_type'] ?? ''), \strlen('.lq.'));

            if ('RecordNewRound' === $type) {
                if (null !== $round) {
                    $rounds[] = $round;
                }

                $ju = (int) ($record['ju'] ?? 0);
                $round = [
                    'roundIndex' => \count($rounds),
                    'chang' => (int) ($record['chang'] ?? 0),
                    'ju' => $ju,
                    'ben' => (int) ($record['ben'] ?? 0),
                    'dealer' => $ju === $seat,
                    'startScore' => (int) ($record['scores'][$seat] ?? 0),
                    'endScore' => null,
                    'outcome' => null,
                    'tsumo' => false,
                    'riichi' => false,
                    'called' => false,
                    'discards' => 0,
                    'winValue' => null,
                    'han' => null,
                    'fu' => null,
                    'yakuman' => false,
                ];

                continue;
            }

            if (null === $round || null !== $round['outcome']) {
                continue;
            }

            $own = (int) ($record['seat'] ?? 0) === $seat;

            switch ($type) {
                case 'RecordDiscardTile':
                    if ($own) {
                        ++$round['discards'];
                        $round['riichi'] = $round['riichi'] || !empty($record['is_liqi']) || !empty($record['is_wliqi']);
                    }
                    break;

                case 'RecordChiPengGang':
                    if ($own) {
                        $round['called'] = true;
                    }
                    break;

                case 'RecordAnGangAddGang':
                    // An added kan upgrades an existing pon (already counted); a closed kan is not a call.
                    break;

                case 'RecordHule':
                    $round = $this->applyHule($round, $record, $seat);
                    break;

                case 'RecordNoTile':
                    $round['outcome'] = self::OUTCOME_DRAW;
                    $round['endScore'] = $this->noTileEndScore($round, $record, $seat);
                    break;

                case 'RecordLiuJu':
                    $round['outcome'] = self::OUTCOME_ABORTIVE;
                    $round['endScore'] = $round['startScore'] - ($round['riichi'] ? 1000 : 0);
                    break;
            }
        }

        if (null !== $round) {
            $rounds[] = $round;
        }

        return $rounds;
    }

    /**
     * v2 replays keep events in actions[].result, v1 replays in records[].
     */
    private function records(array $log): iterable
    {
        foreach ($log['actions'] ?? [] as $action) {
            if (isset($action['result']['_type'])) {
                yield $action['result'];
            }
        }

        foreach ($log['records'] ?? [] as $record) {
            if (isset($record['_type'])) {
                yield $record;
            }
        }
    }

    private function applyHule(array $round, array $record, int $seat): array
    {
        $hules = $record['hules'] ?? [];
        $deltas = $record['delta_scores'] ?? [];
        $zimo = !empty($hules[0]['zimo']);

        $ownHule = null;

        foreach ($hules as $hule) {
            if ((int) ($hule['seat'] ?? 0) === $seat) {
                $ownHule = $hule;
                break;
            }
        }

        $round['tsumo'] = $zimo;
        $round['endScore'] = isset($record['scores'][$seat]) ? (int) $record['scores'][$seat] : null;

        if (null !== $ownHule) {
            $round['outcome'] = self::OUTCOME_WIN;
            $round['winValue'] = (int) ($ownHule['dadian'] ?? $ownHule['point_sum'] ?? 0);
            $round['han'] = (int) ($ownHule['count'] ?? 0);
            $round['fu'] = (int) ($ownHule['fu'] ?? 0);
            $round['yakuman'] = !empty($ownHule['yiman']);
        } elseif (!$zimo && (int) ($deltas[$seat] ?? 0) < 0) {
            // On ron only the discarder pays
            $round['outcome'] = self::OUTCOME_DEAL_IN;
        } else {
            $round['outcome'] = self::OUTCOME_OTHER_WIN;
        }

        return $round;
    }

    private function noTileEndScore(array $round, array $record, int $seat): int
    {
        $scores = $record['scores'] ?? [];
        $last = end($scores);

        if (false === $last || !isset($last['old_scores'][$seat])) {
            return $round['startScore'] - ($round['riichi'] ? 1000 : 0);
        }

        return (int) $last['old_scores'][$seat] + (int) ($last['delta_scores'][$seat] ?? 0);
    }
}
