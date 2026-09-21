import * as core from '@actions/core';
import * as github from '@actions/github';
import {exec, getExecOutput} from '@actions/exec';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {getPackages} from '@manypkg/get-packages';

const silentOption = {silent: true};

try {
  if (!process.env.GITHUB_TOKEN) {
    throw new Error(
      'Please provide the GITHUB_TOKEN to the snapit GitHub action',
    );
  }

  const {payload, eventName, actor} = github.context;
  const isManual = eventName === 'workflow_dispatch';

  if (!isManual && (!payload.comment || !payload.issue)) {
    throw new Error('No comment or issue found in the payload');
  }

  const ownerRepo = github.context.repo;
  const pullRequestNumber = isManual
    ? Number(core.getInput('pull_request_number'))
    : payload.issue.number;

  if (!Number.isInteger(pullRequestNumber) || pullRequestNumber <= 0) {
    throw new Error(
      'A valid pull_request_number input is required for manual runs',
    );
  }

  const triggeringUser = isManual ? actor : payload.comment.user.login;
  const branch = core.getInput('branch');
  const commentCommand = core.getInput('comment_command');
  const commentPrefix = core.getInput('comment_prefix');
  const commentSuffix = core.getInput('comment_suffix');
  const commentIsGlobal = core.getInput('comment_is_global') === 'true';
  const postInstallScript = core.getInput('post_install_script');
  const buildScript = core.getInput('build_script');
  const commentPackages = core.getInput('comment_packages');
  const includePrivatePackages =
    core.getInput('include_private_packages') === 'true';
  const cwd = core.getInput('cwd');
  const octokit = github.getOctokit(process.env.GITHUB_TOKEN);
  const releaseBranch =
    core.getInput('release_branch') ?? 'changeset-release/main';

  if (cwd) {
    process.chdir(cwd);
  }

  const isYarn = existsSync('yarn.lock');
  const isPnpm = existsSync('pnpm-lock.yaml');
  const changesetBinary = path.join('node_modules/.bin/changeset');
  const versionPrefix = 'snapshot';

  if (
    isManual ||
    commentCommand.split(',').indexOf(payload.comment.body) !== -1
  ) {
    if (!isManual) {
      await octokit.rest.reactions.createForIssueComment({
        ...ownerRepo,
        comment_id: payload.comment.id,
        content: 'eyes',
      });
    }

    // Check if user has permissions to run /snapit
    const actorPermission = (
      await octokit.rest.repos.getCollaboratorPermissionLevel({
        ...ownerRepo,
        username: triggeringUser,
      })
    ).data.permission;

    if (!['write', 'admin'].includes(actorPermission)) {
      const errorMessage =
        'Only users with write permission to the repository can run /snapit';
      await octokit.rest.issues.createComment({
        ...ownerRepo,
        issue_number: pullRequestNumber,
        body: errorMessage,
      });
      throw new Error(errorMessage);
    }

    // Check if pull request is from a forked repo
    const pullRequest = await octokit.rest.pulls.get({
      ...ownerRepo,
      pull_number: pullRequestNumber,
    });

    if (
      `${ownerRepo.owner}/${ownerRepo.repo}` !==
      pullRequest.data.head.repo.full_name
    ) {
      throw new Error(
        '`/snapit` is not supported on pull requests from forked repositories.',
      );
    }

    await exec(
      'gh',
      ['pr', 'checkout', pullRequestNumber.toString()],
      silentOption,
    );

    const {stdout: currentBranch} = await getExecOutput(
      'git',
      ['branch', '--show-current'],
      silentOption,
    );

    // Because changeset entries are consumed and removed on the
    // 'changeset-release/main' branch, we need to reset the files
    // so the following 'changeset version --snapshot' command will
    // regenerate the package version bumps with the snapshot releases
    if (currentBranch.trim() === releaseBranch) {
      await exec(
        'git',
        ['checkout', 'origin/main', '--', '.changeset'],
        silentOption,
      );
    }

    // Running install to get the changesets package from the project
    if (isYarn) {
      await exec('yarn', ['install', '--frozen-lockfile']);
    } else if (isPnpm) {
      await exec('pnpm', ['install', '--frozen-lockfile']);
    } else {
      await exec('npm', ['ci']);
    }

    // Run post install script after dependencies are installed
    if (postInstallScript) {
      await runScript(postInstallScript);
    }

    await exec(changesetBinary, ['version', '--snapshot', versionPrefix]);

    const {packages} = await getPackages(process.cwd());

    interface Snapshot {
      package: string;
      version: string;
      timestamp: string;
      fullString: string;
    }

    const snapshots: Snapshot[] = [];
    packages.forEach(({packageJson}) => {
      const {name, version, private: isPrivate} = packageJson;
      if (
        name &&
        version &&
        (!isPrivate || includePrivatePackages) &&
        version.includes(versionPrefix)
      ) {
        const timestamp = version.split('-').at(-1);
        snapshots.push({
          package: name,
          version,
          timestamp,
          fullString: `${name}@${version}`,
        });
      }
    });

    if (!snapshots.length) {
      throw new Error('Changeset publish did not create new tags.');
    }

    const snapshotTimestamp = snapshots[0].timestamp;

    // Run after `changeset version` so build scripts can use updated versions
    if (buildScript) {
      await runScript(buildScript);
    }

    if (branch) {
      // We all think this is weird
      // Context: https://github.com/orgs/community/discussions/26560
      await exec('git', [
        'config',
        '--global',
        'user.email',
        '41898282+github-actions[bot]@users.noreply.github.com',
      ]);
      await exec('git', [
        'config',
        '--global',
        'user.name',
        'github-actions[bot]',
      ]);
      await exec('git', ['add', '.']);
      await exec('git', [
        'commit',
        '-m',
        `${pullRequest.data.title} ${versionPrefix}-${snapshotTimestamp}`,
      ]);
      await exec('git', ['checkout', '-b', branch]);
      await exec('git', ['push', '--force', 'origin', branch]);
    } else {
      await exec(changesetBinary, [
        'publish',
        '--no-git-tags',
        '--snapshot',
        '--tag',
        versionPrefix,
      ]);
    }

    const filteredSnapshots = commentPackages
      ? snapshots.filter((snapshot: Snapshot) =>
          commentPackages
            .split(',')
            .some((filter) => snapshot.package === filter),
        )
      : snapshots;
    const multiple = filteredSnapshots.length > 1;

    const introMessage = branch
      ? `Your snapshot${multiple ? 's are' : ' is'} being published.**\n\n`
      : `Your snapshot${multiple ? 's have' : ' has'} been published to npm.**\n\n`;

    const globalInstallMessage = isYarn
      ? 'yarn global add'
      : isPnpm
        ? 'pnpm i -g'
        : 'npm i -g';

    const globalPackagesMessage =
      '```bash\n' +
      filteredSnapshots
        .map((pkg) => `${globalInstallMessage} ${pkg.fullString}`)
        .join('\n') +
      '\n```';

    const localDependenciesMessage =
      '```json\n' +
      filteredSnapshots
        .map((tag) => `"${tag.package}": "${tag.version}"`)
        .join(',\n') +
      '\n```';

    const defaultMessage = commentIsGlobal
      ? `Test the snapshot by installing your package globally:`
      : `Test the snapshot${multiple ? 's' : ''} by updating your \`package.json\` with the newly published version${multiple ? 's' : ''}:`;

    const body =
      `🫰✨ **Thanks @${triggeringUser}! ${introMessage}` +
      `${commentPrefix ? commentPrefix + '  ' : ''}${defaultMessage}\n` +
      `${commentIsGlobal ? `${globalPackagesMessage}` : `${localDependenciesMessage}`}` +
      `${commentSuffix ? `\n\n${commentSuffix}` : ''}`;

    await octokit.rest.issues.createComment({
      ...ownerRepo,
      issue_number: pullRequestNumber,
      body,
    });

    if (!isManual) {
      await octokit.rest.reactions.createForIssueComment({
        ...ownerRepo,
        comment_id: payload.comment.id,
        content: 'rocket',
      });
    }
  }
} catch (error) {
  core.setFailed(error.message);
}

async function runScript(script: string) {
  const commands = script.split('&&').map((cmd) => cmd.trim());
  for (const cmd of commands) {
    const [cmdName, ...cmdArgs] = cmd.split(/\s+/);
    try {
      await exec(cmdName, cmdArgs);
    } catch (error) {
      throw new Error(
        `Failed to run ${cmdName} ${cmdArgs.join(' ')}: ${error.message}`,
      );
    }
  }
}
