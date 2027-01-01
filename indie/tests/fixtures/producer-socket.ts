import { ConnectError, Code, type ServiceImpl } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { chmod, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { ExecutionService } from "../../generated/producer/execution_pb.ts";

export async function fixtureProducerSocket(
  path: string,
  routes: Partial<ServiceImpl<typeof ExecutionService>>,
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const server = createServer(
    connectNodeAdapter({
      grpc: false,
      grpcWeb: false,
      interceptors: [
        (next) => async (request) => {
          try {
            return await next(request);
          } catch (error) {
            if (error instanceof ConnectError) {
              throw error;
            }

            throw new ConnectError(
              error instanceof Error ? error.message : String(error),
              Code.FailedPrecondition,
            );
          }
        },
      ],
      routes(router) {
        router.service(ExecutionService, routes);
      },
    }),
  );
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(path, ready);
  });
  await chmod(path, 0o600);

  return async () =>
    new Promise<void>((ready, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          ready();
        }
      });
      server.closeAllConnections();
    });
}
