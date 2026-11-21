<?php

namespace Patrickj\Contao\MjsBundle\Command;

use Patrickj\Contao\MjsBundle\Calculation\SnapshotCalculator;
use Patrickj\Contao\MjsBundle\Import\GameImporter;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Symfony\Component\Console\Style\SymfonyStyle;

#[AsCommand(name: 'mjs:recalculate', description: 'Rebuilds the calculated Mahjong Soul snapshots (tl_patrickj_mjs_calc) from the imported games.')]
class RecalculateCommand extends Command
{
    public function __construct(
        private readonly GameImporter $importer,
        private readonly SnapshotCalculator $calculator,
    ) {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption('replays', null, InputOption::VALUE_NONE, 'Re-analyze all stored replays into rounds first (after changes to ReplayAnalyzer)');
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $io = new SymfonyStyle($input, $output);

        if ($input->getOption('replays')) {
            $io->writeln(\sprintf('Re-analyzed %d replays.', $this->importer->reanalyzeReplays()));
        }

        foreach ($this->calculator->accounts() as $accountId) {
            $io->writeln(\sprintf('Account %d: %d snapshots.', $accountId, $this->calculator->rebuild($accountId)));
        }

        $io->success('Done.');

        return Command::SUCCESS;
    }
}
