<?php

namespace Patrickj\Contao\MjsBundle\Cors;

use Nelmio\CorsBundle\Options\ProviderInterface;
use Symfony\Component\HttpFoundation\Request;

/**
 * Allows the game's page to call /_mjs/import and /_mjs/missing (userscripts/mjs-sync.user.js).
 *
 * Contao's CORS listener (nelmio) answers all preflight requests itself, before routing, so the
 * controller cannot add these headers. Registered with a higher priority than Contao's provider,
 * so these options win for the import path.
 */
class ImportCorsProvider implements ProviderInterface
{
    private const PATHS = ['/_mjs/import', '/_mjs/missing'];
    private const ALLOWED_ORIGIN = 'https://mahjongsoul.game.yo-star.com';

    public function getOptions(Request $request): array
    {
        if (!\in_array($request->getPathInfo(), self::PATHS, true)) {
            return [];
        }

        return [
            'allow_credentials' => false,
            'allow_origin' => [self::ALLOWED_ORIGIN],
            'allow_private_network' => false,
            'allow_headers' => ['authorization', 'content-type'],
            'allow_methods' => ['GET', 'POST'],
            'expose_headers' => [],
            'max_age' => 86400,
            'origin_regex' => false,
            'skip_same_as_origin' => true,
        ];
    }
}
