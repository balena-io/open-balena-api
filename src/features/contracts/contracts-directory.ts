import _ from 'lodash';
import * as tar from 'tar';
import glob from 'fast-glob';
import fs from 'fs';
import path from 'path';
import os from 'os';
import validator from 'validator';
import type { RepositoryInfo, Contract } from './index.ts';
import { getBase64DataUri } from '../../lib/utils.ts';
import { captureException } from '../../infra/error-handling/index.ts';
import { CONTRACT_ALLOWLIST } from '../../lib/config.ts';
import { gzipCodec } from './tar-gzip-codec.ts';
import { MINUTES } from '@balena/env-parsing';

// The lock TTL of the scheduled contract sync job, ie the time after which the job is
// considered crashed and another instance can start syncing
export const CONTRACT_SYNC_TTL = 20 * MINUTES;
// Fetching is only part of the sync, so it gets half of the TTL. This leaves enough
// time for the rest of the sync to finish before the lock expires, so a slow fetch
// can't end up overlapping with another instance's sync
export const CONTRACT_FETCH_TIMEOUT = CONTRACT_SYNC_TTL / 2;

const CONTRACTS_BASE_DIR = path.join(os.tmpdir(), 'contracts');

// All assets that are stored together with the contract are encoded and stored in a dataurl format.
const handleLocalAssetUrl = async (assetUrl: string): Promise<string> => {
	switch (path.extname(assetUrl)) {
		case '.svg': {
			return getBase64DataUri(assetUrl, 'image/svg+xml');
		}
		case '.png': {
			return getBase64DataUri(assetUrl, 'image/png');
		}
		default:
			return '';
	}
};

const normalizeAssets = async (
	contractFilepath: string,
	assets: NonNullable<Contract['assets']>,
) => {
	const normalizedAssets: Contract['assets'] = {};

	await Promise.all(
		Object.entries(assets).map(async ([key, asset]) => {
			if (validator.isURL(asset.url)) {
				normalizedAssets[key] = asset;
				return;
			}

			try {
				// Convert from relative to absolute path for the asset file and make sure it doesn't try to access files outside of the contract folder.
				const contractDir = path.dirname(contractFilepath);
				const assetRealPath = await fs.promises.realpath(
					path.join(contractDir, asset.url),
				);

				if (!assetRealPath.startsWith(contractDir)) {
					captureException(
						new Error('Invalid contract asset URL'),
						`Contract asset URL '${asset.url}' is invalid, excluding asset from contract`,
					);
					return;
				}

				normalizedAssets[key] = {
					...asset,
					url: await handleLocalAssetUrl(assetRealPath),
				};
			} catch (err) {
				captureException(
					err,
					`Failed to normalize contract asset for url ${asset.url}, excluding asset`,
				);
			}
		}),
	);

	return normalizedAssets;
};

const normalizeContract = async (
	contractFilepath: string,
	contract: Contract,
) => {
	try {
		contract.aliases ??= [];
		if (
			Array.isArray(contract.aliases) &&
			!contract.aliases.includes(contract.slug)
		) {
			contract.aliases.push(contract.slug);
		}

		if (contract.assets != null) {
			contract.assets = await normalizeAssets(
				contractFilepath,
				contract.assets,
			);
		}
	} catch (err) {
		captureException(
			err,
			`Failed to normalize contract on path ${contractFilepath}, skipping contract`,
		);
	}
	return contract;
};

const getArchiveLinkForRepo = (repo: RepositoryInfo) => {
	return `https://api.github.com/repos/${repo.owner}/${repo.name}/tarball/${
		repo.branch ?? ''
	}`;
};

export const removeContractDirectory = async () => {
	await fs.promises.rm(CONTRACTS_BASE_DIR, { recursive: true });
};

const getContractDirectory = (repo: RepositoryInfo) =>
	path.join(CONTRACTS_BASE_DIR, `${repo.owner}-${repo.name}`);

const getRequestInit = (repo: RepositoryInfo): RequestInit => {
	const auth =
		repo.token == null
			? ''
			: // legacy `username:token` Basic authentication.
				// TODO: Consider dropping in the next major
				/^([\w-])+:\w+$/.test(repo.token)
				? `Basic ${Buffer.from(repo.token).toString('base64')}`
				: // direct token consumption (eg: Personal Access Token authentication)
					`Bearer ${repo.token}`;
	return {
		redirect: 'follow',
		headers: {
			'User-Agent': 'balena',
			Authorization: auth,
		},
	};
};

const fetchContractRepo = async (repo: RepositoryInfo, signal: AbortSignal) => {
	// Extract into a temporary directory, and only merge it into the repo's directory once the whole archive
	// has been extracted, so that a failed or aborted download leaves the previous contracts intact.
	// The temporary directory is removed once we're done with it, whether that succeeded or not.
	await using downloadDir = await fs.promises.mkdtempDisposable(
		path.join(os.tmpdir(), 'contracts-download-'),
	);
	const response = await fetch(getArchiveLinkForRepo(repo), {
		...getRequestInit(repo),
		signal,
	});
	if (response.status !== 200 || response.body == null) {
		// On any non-200 responses just error. We won't consume the body, so
		// cancel it to release the underlying connection, ignoring any failure
		// to do so so that it can't mask the invalid response error.
		await response.body?.cancel().catch(() => undefined);
		throw new Error(
			`Invalid response while fetching contracts: ${response.status} ${response.statusText}`,
		);
	}

	// tar cancels the body when it reaches the end of the archive, discarding
	// any padding after it, and when the extraction fails, which aborts the
	// download
	await tar.extract({
		input: response.body,
		cwd: downloadDir.path,
		strip: 1,
		codecs: [gzipCodec],
	});

	// Merge rather than replace, as extracting in place used to
	await fs.promises.cp(downloadDir.path, getContractDirectory(repo), {
		recursive: true,
		force: true,
	});
};

// Keeps the contract repos locally and in sync with upstream, if accessible.
export const fetchContractsLocally = async (repos: RepositoryInfo[]) => {
	// Stop the other downloads as soon as one fails, since the sync then goes ahead without them
	const failed = new AbortController();
	// A single timeout for fetching all the repos, which includes streaming their bodies
	const signal = AbortSignal.any([
		AbortSignal.timeout(CONTRACT_FETCH_TIMEOUT),
		failed.signal,
	]);
	await fs.promises.mkdir(CONTRACTS_BASE_DIR, { recursive: true });
	// Wait for all of them to settle, so that none is still extracting once the sync goes ahead
	await Promise.allSettled(
		repos.map(async (repo) => {
			try {
				await fetchContractRepo(repo, signal);
			} catch (err) {
				if (!failed.signal.aborted) {
					failed.abort(err);
				}
				throw err;
			}
		}),
	);
	if (failed.signal.aborted) {
		throw failed.signal.reason;
	}
};

export const getContracts = async (type: string): Promise<Contract[]> => {
	if (!type) {
		return [];
	}

	const contractDirs = await glob(`${CONTRACTS_BASE_DIR}/**`);
	if (!contractDirs.length) {
		return [];
	}

	let contractFiles = await glob(
		`${CONTRACTS_BASE_DIR}/**/contracts/${type}/**/*.json`,
	);
	if (!contractFiles.length) {
		return [];
	}

	// If there are explicit includes, then everything else is excluded so we need to
	// filter the contractFiles list to include only contracts that are in the CONTRACT_ALLOWLIST map
	if (CONTRACT_ALLOWLIST.size > 0) {
		const slugRegex = new RegExp(`/contracts/(${RegExp.escape(type)}/[^/]+)/`);
		const before = contractFiles.length;
		contractFiles = contractFiles.filter((file) => {
			// Get the contract slug from the file path
			const deviceTypeSlug = file.match(slugRegex)?.[1];
			if (!deviceTypeSlug) {
				return false;
			}

			// Check if this slug is included in the map
			return CONTRACT_ALLOWLIST.has(deviceTypeSlug);
		});

		console.log(
			`CONTRACT_ALLOWLIST reduced ${type} contract slugs from ${before} to ${contractFiles.length}`,
		);
	}

	const contracts = await Promise.all(
		contractFiles.map(async (file) => {
			let contract;
			try {
				contract = JSON.parse(
					await fs.promises.readFile(file, { encoding: 'utf8' }),
				);
			} catch (err) {
				err.message = `Failed to parse contract '${file}': ${err.message}`;
				throw err;
			}

			return await normalizeContract(file, contract);
		}),
	);

	return _.uniqBy(contracts, (contract) => contract.slug);
};
