import { ListMultipartUploadsCommand, type S3Client } from '@aws-sdk/client-s3';
import { S3Storage } from '../../src/storage/s3.storage';

function storageWith(send: jest.Mock): S3Storage {
  return new S3Storage({ send } as unknown as S3Client, {
    bucket: 'reup-media',
    keyPrefix: 'source/',
    staleUploadMs: 86_400_000,
  });
}

describe('S3Storage.ping', () => {
  it('asks the bucket for one unfinished upload, the read the downloader key is granted on MinIO and R2', async () => {
    const send = jest.fn(async (_command: unknown) => ({ Uploads: [] }));
    await storageWith(send).ping();
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0] as ListMultipartUploadsCommand;
    expect(command).toBeInstanceOf(ListMultipartUploadsCommand);
    expect(command.input).toEqual({ Bucket: 'reup-media', MaxUploads: 1 });
  });

  it('rejects when the store refuses or cannot be reached', async () => {
    const send = jest.fn(async () => {
      throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
    });
    await expect(storageWith(send).ping()).rejects.toThrow('Access Denied');
  });
});
