<?php

namespace Patrickj\Contao\MjsBundle\Controller\Api;

use Patrickj\Contao\MjsBundle\Calculation\SnapshotCalculator;
use Patrickj\Contao\MjsBundle\Import\GameImporter;
use Psr\Log\LoggerInterface;
use Symfony\Component\DependencyInjection\Attribute\Autowire;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Attribute\AsController;
use Symfony\Component\Routing\Attribute\Route;

/**
 * Receives games from userscripts/mjs-sync.user.js, which runs on the game's page
 * (CORS: see Cors\ImportCorsProvider).
 *
 * POST /_mjs/import
 * Authorization: Bearer <MJS_IMPORT_TOKEN>
 * {"accountId": 123, "games": [<list entry>, ...], "replays": [{"uuid", "head", "data"}, ...]}
 *
 * Answers {"accepted": ["game:<uuid>", "replay:<uuid>"], "failed": [{"key", "error"}]};
 * the userscript remembers accepted keys and never sends them again.
 *
 * GET /_mjs/missing?accountId=123
 * Answers {"uuids": [...]}: ranked games without a replay, newest first (for __mjs.sync.fetchReplays()).
 */
#[AsController]
class ImportController
{
    public function __construct(
        private readonly GameImporter $importer,
        private readonly SnapshotCalculator $calculator,
        private readonly LoggerInterface $logger,
        #[Autowire('%env(MJS_IMPORT_TOKEN)%')]
        private readonly string $token,
    ) {
    }

    #[Route('/_mjs/import', name: 'patrickj_mjs_import', methods: ['POST'], defaults: ['_token_check' => false])]
    public function import(Request $request): Response
    {
        $denied = $this->checkToken($request);

        if (null !== $denied) {
            return $denied;
        }

        try {
            $payload = json_decode($request->getContent(), true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException $e) {
            return $this->json(['error' => 'invalid JSON: '.$e->getMessage()], Response::HTTP_BAD_REQUEST);
        }

        $accountId = (int) ($payload['accountId'] ?? 0);

        if ($accountId <= 0) {
            return $this->json(['error' => 'accountId missing'], Response::HTTP_BAD_REQUEST);
        }

        $accepted = [];
        $failed = [];

        foreach ($payload['games'] ?? [] as $entry) {
            try {
                $accepted[] = 'game:'.$this->importer->importListEntry((array) $entry, $accountId);
            } catch (\InvalidArgumentException|\JsonException $e) {
                $failed[] = ['key' => 'game:'.($entry['uuid'] ?? '?'), 'error' => $e->getMessage()];
            } catch (\Throwable $e) {
                // Unexpected (e.g. database) errors: answer with the message so the userscript can show it
                $this->logger->error('MJS import of game failed: '.$e->getMessage(), ['exception' => $e]);
                $failed[] = ['key' => 'game:'.($entry['uuid'] ?? '?'), 'error' => $e::class.': '.$e->getMessage()];
            }
        }

        foreach ($payload['replays'] ?? [] as $replay) {
            try {
                $accepted[] = 'replay:'.$this->importer->importReplay((array) $replay, $accountId);
            } catch (\InvalidArgumentException|\JsonException $e) {
                $failed[] = ['key' => 'replay:'.($replay['uuid'] ?? '?'), 'error' => $e->getMessage()];
            } catch (\Throwable $e) {
                // Unexpected (e.g. database) errors: answer with the message so the userscript can show it
                $this->logger->error('MJS import of replay failed: '.$e->getMessage(), ['exception' => $e]);
                $failed[] = ['key' => 'replay:'.($replay['uuid'] ?? '?'), 'error' => $e::class.': '.$e->getMessage()];
            }
        }

        $result = ['accepted' => $accepted, 'failed' => $failed];

        if ($accepted) {
            // The import itself succeeded, so a calculation problem must not make the userscript resend
            try {
                $result['snapshots'] = $this->calculator->rebuild($accountId);
            } catch (\Throwable $e) {
                $result['calcError'] = $e->getMessage();
            }
        }

        return $this->json($result);
    }

    #[Route('/_mjs/missing', name: 'patrickj_mjs_missing', methods: ['GET'], defaults: ['_token_check' => false])]
    public function missing(Request $request): Response
    {
        $denied = $this->checkToken($request);

        if (null !== $denied) {
            return $denied;
        }

        $accountId = $request->query->getInt('accountId');

        if ($accountId <= 0) {
            return $this->json(['error' => 'accountId missing'], Response::HTTP_BAD_REQUEST);
        }

        return $this->json(['uuids' => $this->importer->gamesWithoutReplay($accountId, array_keys(SnapshotCalculator::MODES))]);
    }

    private function checkToken(Request $request): ?Response
    {
        if ('' === $this->token) {
            return $this->json(['error' => 'import disabled: MJS_IMPORT_TOKEN is not set'], Response::HTTP_SERVICE_UNAVAILABLE);
        }

        if (!hash_equals('Bearer '.$this->token, (string) $request->headers->get('Authorization'))) {
            return $this->json(['error' => 'invalid token'], Response::HTTP_UNAUTHORIZED);
        }

        return null;
    }

    private function json(array $data, int $status = Response::HTTP_OK): JsonResponse
    {
        return new JsonResponse($data, $status);
    }
}
