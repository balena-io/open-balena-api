import * as fixtures from './test-lib/fixtures.ts';
import * as registryMock from './test-lib/registry-mock.ts';
import { waitFor } from './test-lib/common.ts';
import * as versions from './test-lib/versions.ts';
import * as config from '../src/lib/config.ts';
import {
	deleteImage,
	getManifestDigest,
	listRepoTags,
	s3Client,
	TEST_MOCK_ONLY as registryTestMockOnly,
} from '../src/features/registry/registry.ts';
import { getMockServer } from './test-lib/mockttp-server.ts';
import { mock } from 'node:test';
import type { RequestRuleBuilder } from 'mockttp';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { permissions, sbvrUtils } from '@balena/pinejs';
import {
	expectNewSettledTasks,
	resetLatestTaskIds,
} from './test-lib/api-helpers.ts';
import { expect } from 'chai';

const { api } = sbvrUtils;

function stripRegistryHost(location: string) {
	return location.replace(`${config.REGISTRY2_HOST}/`, '');
}

export default () => {
	versions.test((version, pineTest) => {
		// Don't need to test all versions since this is for behind the scenes cleanup.
		if (version !== 'resin') {
			return;
		}

		describe('registry image deletion', () => {
			const ctx: AnyObject = {};
			let pineUser: typeof pineTest;

			async function createRelease(applicationId: number) {
				const now = new Date();
				const { body: release } = await pineUser.post({
					resource: 'release',
					body: {
						belongs_to__application: applicationId,
						start_timestamp: now,
						end_timestamp: now,
						commit: randomUUID(),
						status: 'success',
						composition: {},
						source: 'local',
					},
				});
				return release;
			}

			async function createImage(
				serviceId: number,
				options?: {
					releaseIds?: number[];
					stages?: number;
					tags?: string[];
				},
			) {
				const now = new Date();
				const digest = registryMock.genDigest();
				const stages = options?.stages ?? 1;
				const { body: image } = await pineUser.post({
					resource: 'image',
					body: {
						content_hash: digest,
						start_timestamp: now,
						is_a_build_of__service: serviceId,
						status: 'success',
						push_timestamp: now,
					},
				});

				for (const releaseId of options?.releaseIds ?? []) {
					await pineUser.post({
						resource: 'image__is_part_of__release',
						body: {
							image: image.id,
							is_part_of__release: releaseId,
						},
					});
				}

				const repository = stripRegistryHost(
					image.is_stored_at__image_location,
				);
				return {
					repository,
					dbImage: image,
					registryImage: registryMock.addImage(
						repository,
						digest,
						options?.tags,
					),
					cacheImages: registryMock.addCacheImages(
						repository,
						stages,
						options?.tags,
					),
				};
			}

			function checkIsDeleted(
				images: Array<Awaited<ReturnType<typeof createImage>>>,
			) {
				return images.every(
					(i) =>
						i.registryImage.isDeleted === true &&
						i.cacheImages.every((ci) => ci.isDeleted === true),
				);
			}

			async function expectSettledTasks(
				images: Array<Awaited<ReturnType<typeof createImage>>>,
			) {
				await expectNewSettledTasks('delete_registry_images', [
					{
						status: 'succeeded',
						is_executed_with__parameter_set: {
							images: images.map((i) => ({
								location: i.dbImage.is_stored_at__image_location,
							})),
						},
					},
				]);
			}

			async function getImage(imageId: number) {
				return await api.resin.get({
					resource: 'image',
					id: imageId,
					passthrough: { req: permissions.rootRead },
					options: { $select: 'id' },
				});
			}

			async function getReleaseImageIds(releaseId: number) {
				const releaseImages = await api.resin.get({
					resource: 'image__is_part_of__release',
					passthrough: { req: permissions.rootRead },
					options: {
						$select: 'image',
						$filter: { is_part_of__release: releaseId },
					},
				});
				return releaseImages.map((ri) => ri.image.__id);
			}

			before(async function () {
				const fx = await fixtures.load('26-registry-image-deletion');
				ctx.fixtures = fx;
				ctx.admin = fx.users.admin;
				pineUser = pineTest.clone({
					passthrough: {
						user: ctx.admin,
					},
				});
				ctx.app1 = fx.applications.app1;
				ctx.app2 = fx.applications.app2;
				ctx.service1 = fx.services.service1;
				ctx.service2 = fx.services.service2;
				ctx.service3 = fx.services.service3;

				// Applications always track the latest release on creation, which
				// would make the releases created here undeletable target releases.
				await pineUser
					.patch({
						resource: 'application',
						id: ctx.app2.id,
						body: { should_track_latest_release: false },
					})
					.expect(200);

				await resetLatestTaskIds('delete_registry_images');

				// Create an image that should not be deleted.
				// If it was marked for deletion via a task, it would
				// cause a test to fail as it would include this image
				// in its is_executed_with__parameter_set.
				ctx.notDeletedImage = await createImage(ctx.service2.id);
			});

			after(async () => {
				delete ctx.fixtures.applications['app1'];
				registryMock.reset();
				await fixtures.clean(ctx.fixtures);
			});

			it('should mark for deletion when an image is deleted', async () => {
				const image = await createImage(ctx.service1.id);
				await pineUser.delete({
					resource: 'image',
					id: image.dbImage.id,
				});

				await waitFor({
					checkFn: () => checkIsDeleted([image]),
				});
				await expectSettledTasks([image]);
			});

			it('should mark all images in repository for deletion', async () => {
				const imageA = await createImage(ctx.service1.id);

				// Add another image to repository "out-of-band".
				// This represents images that could be pushed
				// directly to the repository by users.
				const imageB = registryMock.addImage(
					imageA.repository,
					registryMock.genDigest(),
				);

				await pineUser.delete({
					resource: 'image',
					id: imageA.dbImage.id,
				});

				await waitFor({
					checkFn: () => checkIsDeleted([imageA]) && imageB.isDeleted === true,
				});
				await expectSettledTasks([imageA]);
			});

			it('should retry on registry storage errors', async () => {
				// Make the first storage delete fail, which causes the first task
				// attempt to fail, but the retry attempt should then succeed.
				registryMock.setNextDeleteObjectsError('mock error');
				const consoleSpy = mock.method(console, 'error');
				try {
					const image = await createImage(ctx.service1.id);
					await pineUser.delete({
						resource: 'image',
						id: image.dbImage.id,
					});

					await waitFor({
						checkFn: () => checkIsDeleted([image]),
					});
					await expectSettledTasks([image]);
					expect(
						consoleSpy.mock.calls.some(
							({ arguments: [message, error] }) =>
								typeof message === 'string' &&
								message.includes('Error deleting registry images') &&
								error instanceof Error &&
								/Failed to delete \d+ object\(s\) under .*mock error/.test(
									error.message,
								),
						),
						'Expected console.error to be called with the registry deletion error',
					).to.be.true;
				} finally {
					consoleSpy.mock.restore();
				}
			});

			it('should not fail when image does not exist in registry', async () => {
				const image = await createImage(ctx.service1.id);
				registryMock.deleteImage(image.registryImage);
				await pineUser.delete({
					resource: 'image',
					id: image.dbImage.id,
				});

				await expectSettledTasks([image]);
			});

			it('should not delete from registry if image is still referenced in database', async () => {
				const consoleSpy = mock.method(console, 'info');
				try {
					const image = await createImage(ctx.service2.id);

					// Create a deletion task without deleting the DB record.
					// The task should detect the image is still referenced and skip it.
					await api.tasks.post({
						resource: 'task',
						passthrough: { req: permissions.root },
						body: {
							is_executed_by__handler: 'delete_registry_images',
							is_executed_with__parameter_set: {
								images: [
									{
										location: image.dbImage.is_stored_at__image_location,
									},
								],
							},
							attempt_limit: config.ASYNC_TASK_ATTEMPT_LIMIT,
						},
					});

					await expectNewSettledTasks('delete_registry_images', [
						{
							status: 'succeeded',
							is_executed_with__parameter_set: {
								images: [
									{
										location: image.dbImage.is_stored_at__image_location,
									},
								],
							},
						},
					]);
					expect(image.registryImage.isDeleted).to.be.false;
					expect(
						consoleSpy.mock.calls.map(({ arguments: [message] }) => message),
					).to.include('[delete_registry_images_task] Processed 0/0 images');
				} finally {
					consoleSpy.mock.restore();
				}
			});

			it('should delete multi-stage cache images when an image is deleted', async () => {
				const image = await createImage(ctx.service1.id, {
					stages: 2,
				});
				await pineUser.delete({
					resource: 'image',
					id: image.dbImage.id,
				});

				await waitFor({
					checkFn: () => checkIsDeleted([image]),
				});
				await expectSettledTasks([image]);
			});

			it('should remove the _manifests directory', async () => {
				const image = await createImage(ctx.service1.id, { stages: 2 });
				expect(registryMock.getManifestObjectKeys(image.repository)).to.not.be
					.empty;

				await pineUser.delete({
					resource: 'image',
					id: image.dbImage.id,
				});

				await waitFor({
					checkFn: () => checkIsDeleted([image]),
				});
				await expectSettledTasks([image]);

				// The entire _manifests directory should be gone for both the
				// repo and its multi-stage cache repos.
				expect(registryMock.getManifestObjectKeys(image.repository)).to.be
					.empty;
				for (const cache of image.cacheImages) {
					expect(registryMock.getManifestObjectKeys(cache.repository)).to.be
						.empty;
				}
			});

			it('should mark for deletion when the only release of an image is deleted', async () => {
				const release = await createRelease(ctx.app2.id);
				const image = await createImage(ctx.service2.id, {
					releaseIds: [release.id],
				});

				await pineUser
					.delete({
						resource: 'release',
						id: release.id,
					})
					.expect(200);

				expect(await getImage(image.dbImage.id)).to.be.undefined;
				await waitFor({
					checkFn: () => checkIsDeleted([image]),
				});
				await expectSettledTasks([image]);
			});

			it('should not mark for deletion when another release still includes the image', async () => {
				const releaseA = await createRelease(ctx.app2.id);
				const releaseB = await createRelease(ctx.app2.id);
				const image = await createImage(ctx.service2.id, {
					releaseIds: [releaseA.id, releaseB.id],
				});

				await pineUser
					.delete({
						resource: 'release',
						id: releaseA.id,
					})
					.expect(200);

				expect(await getImage(image.dbImage.id)).to.have.property(
					'id',
					image.dbImage.id,
				);
				expect(await getReleaseImageIds(releaseA.id)).to.deep.equal([]);
				expect(await getReleaseImageIds(releaseB.id)).to.deep.equal([
					image.dbImage.id,
				]);
				await expectNewSettledTasks('delete_registry_images', []);
				expect(image.registryImage.isDeleted).to.be.false;
			});

			it('should mark for deletion when all releases of an image are deleted together', async () => {
				const releaseA = await createRelease(ctx.app2.id);
				const releaseB = await createRelease(ctx.app2.id);
				const image = await createImage(ctx.service2.id, {
					releaseIds: [releaseA.id, releaseB.id],
				});

				await pineUser
					.delete({
						resource: 'release',
						options: {
							$filter: { id: { $in: [releaseA.id, releaseB.id] } },
						},
					})
					.expect(200);

				expect(await getImage(image.dbImage.id)).to.be.undefined;
				await waitFor({
					checkFn: () => checkIsDeleted([image]),
				});
				await expectSettledTasks([image]);
			});

			it('should mark for deletion once when an image that is part of a release is deleted', async () => {
				const release = await createRelease(ctx.app2.id);
				const image = await createImage(ctx.service2.id, {
					releaseIds: [release.id],
				});

				await pineUser
					.delete({
						resource: 'image',
						id: image.dbImage.id,
					})
					.expect(200);

				expect(await getImage(image.dbImage.id)).to.be.undefined;
				await waitFor({
					checkFn: () => checkIsDeleted([image]),
				});
				await expectSettledTasks([image]);
			});

			it('should mark for deletion when images are deleted via a cascade', async () => {
				// Create multiple releases for the application.
				const [release1, release2] = await Promise.all([
					createRelease(ctx.app1.id),
					createRelease(ctx.app1.id),
				]);
				const images = await Promise.all([
					createImage(ctx.service1.id, { releaseIds: [release1.id] }),
					createImage(ctx.service1.id, { releaseIds: [release1.id] }),
					createImage(ctx.service1.id, { releaseIds: [release2.id] }),
					createImage(ctx.service1.id, { releaseIds: [release2.id] }),
					// An image that is part of both releases.
					createImage(ctx.service1.id, {
						releaseIds: [release1.id, release2.id],
					}),
				]);

				// Delete the application.
				await pineUser.delete({
					resource: 'application',
					id: ctx.app1.id,
				});

				// Assert all images were marked for deletion.
				await waitFor({
					checkFn: () => checkIsDeleted(images),
				});
				await expectSettledTasks(images);
			});

			it('should not mark unrelated images for deletion', () => {
				expect(ctx.notDeletedImage.registryImage.isDeleted).to.be.false;
			});

			it('should list all digests for a given repo and tag', async () => {
				assert(s3Client, 's3Client not defined');

				// Add multiple images with the 'latest' tag.
				const repo = `v2/${randomUUID()}`;
				const digestA = registryMock.genDigest();
				const digestB = registryMock.genDigest();
				registryMock.addImage(repo, digestA, ['latest']);
				registryMock.addImage(repo, digestB, ['latest']);

				// Confirm that all digests are found.
				const digests = await s3Client.listTagDigests(repo, 'latest');
				expect(digests).to.have.lengthOf(2);
				expect(digests).to.have.members([digestA, digestB]);
			});

			// For environments that store registry data in the registry's
			// local filesystem and not in an S3 bucket.
			describe('registry API fallback', () => {
				// We need to undefine the s3Client so the logic
				// uses the registry API fallback instead.
				const realS3Client = s3Client;

				before(() => {
					registryTestMockOnly.s3Client = undefined;
				});

				after(() => {
					registryTestMockOnly.s3Client = realS3Client;
				});

				it('should mark an image and its cache images for deletion', async () => {
					const image = await createImage(ctx.service3.id, {
						stages: 3,
						tags: ['latest'],
					});
					await pineUser.delete({
						resource: 'image',
						id: image.dbImage.id,
					});

					await waitFor({
						checkFn: () => checkIsDeleted([image]),
					});
					await expectSettledTasks([image]);
				});
			});
		});

		describe('registry API requests', () => {
			const repo = 'fetch-test/repo';
			const digest = 'sha256:0123456789abcdef';
			// Take precedence over the registry mock's catch-all rules
			const PRIORITY = 2;
			const registry = (rule: RequestRuleBuilder) =>
				rule.forHostname(config.REGISTRY2_HOST).asPriority(PRIORITY);

			for (const { title, forRequest, call } of [
				{
					title: 'deleteImage',
					forRequest: () =>
						getMockServer().forDelete(`/v2/${repo}/manifests/${digest}`),
					call: () => deleteImage('token', repo, digest),
				},
				{
					title: 'listRepoTags',
					forRequest: () => getMockServer().forGet(`/v2/${repo}/tags/list`),
					call: () => listRepoTags('token', repo),
				},
				{
					title: 'getManifestDigest',
					forRequest: () =>
						getMockServer().forHead(`/v2/${repo}/manifests/latest`),
					call: () => getManifestDigest('token', repo, 'latest'),
				},
			]) {
				it(`${title} should time out after EXTERNAL_HTTP_TIMEOUT_MS`, async () => {
					const timeout = new AbortController();
					const timeoutReason = new DOMException(
						'The operation was aborted due to timeout',
						'TimeoutError',
					);
					// Simulate the timeout firing once the request reaches the registry
					await registry(forRequest())
						.once()
						.thenCallback(() => {
							timeout.abort(timeoutReason);
							return { statusCode: 500 };
						});

					// The timeout is created synchronously, so the mock can be restored straight away,
					// before any other code gets to call `AbortSignal.timeout`
					const timeoutMock = mock.method(
						AbortSignal,
						'timeout',
						() => timeout.signal,
					);
					// Handle the rejection straight away, so a failed assertion below can't leave it unhandled
					const errPromise = call().then(
						() => undefined,
						(err: unknown) => err,
					);
					timeoutMock.mock.restore();
					expect(timeoutMock.mock.calls.map((c) => c.arguments)).to.deep.equal([
						[config.EXTERNAL_HTTP_TIMEOUT_MS],
					]);

					expect(await errPromise).to.equal(timeoutReason);
				});
			}

			it('deleteImage should include the body of an error response in the error', async () => {
				await registry(
					getMockServer().forDelete(`/v2/${repo}/manifests/${digest}`),
				)
					.once()
					.thenReply(500, 'storage failure');
				let err;
				try {
					await deleteImage('token', repo, digest);
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					`Failed to mark ${repo}/${digest} for deletion: [500] Internal Server Error storage failure`,
				);
			});

			it('listRepoTags should include the body of an error response in the error', async () => {
				await registry(getMockServer().forGet(`/v2/${repo}/tags/list`))
					.once()
					.thenReply(500, 'storage failure');
				let err;
				try {
					await listRepoTags('token', repo);
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					`Failed to list tags of ${repo}: [500] Internal Server Error storage failure`,
				);
			});

			it('getManifestDigest should fail on an error response', async () => {
				await registry(getMockServer().forHead(`/v2/${repo}/manifests/latest`))
					.once()
					.thenReply(500);
				let err;
				try {
					await getManifestDigest('token', repo, 'latest');
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					`Failed to resolve ${repo}:latest to a digest: [500] Internal Server Error`,
				);
			});
		});
	});
};
