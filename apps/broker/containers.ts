// Cria e remove o container de cada funcionário. O formato é fixo: de fora só vêm o id e dois números.
import { DockerError, type Docker } from "./docker.ts";

export interface Limits {
  /** `null` usa o padrão do servidor. */
  cpus: number | null;
  memoryMb: number | null;
}

export interface Settings {
  image: string;
  /** Volume com uma subpasta de sockets por usuário. */
  socketsVolume: string;
  cpus: number;
  memoryMb: number;
  /** Cota de disco por usuário; `null` quando o servidor não tem XFS com cotas. */
  diskGb: number | null;
  pids: number;
  runtime: string | null;
}

interface Inspect {
  Id: string;
  Image: string;
  State: { Running: boolean };
  HostConfig: { NanoCpus: number; Memory: number };
}

const LABEL = "lume.user";
const STOP_SECONDS = 5;
const nameOf = (user: string) => `lume-user-${user}`;

const ignore =
  (...statuses: number[]) =>
  (error: unknown): null => {
    if (error instanceof DockerError && statuses.includes(error.status)) return null;
    throw error;
  };

export function createContainers(docker: Docker, settings: Settings) {
  const inspect = (user: string) =>
    docker<Inspect>("GET", `/containers/${nameOf(user)}/json`).catch(ignore(404)) as Promise<Inspect | null>;

  const resources = (limits: Limits) => {
    const memory = Math.round((limits.memoryMb ?? settings.memoryMb) * 1024 * 1024);
    // MemorySwap igual à memória deixa o container sem swap.
    return { NanoCpus: Math.round((limits.cpus ?? settings.cpus) * 1e9), Memory: memory, MemorySwap: memory };
  };

  async function create(user: string, limits: Limits): Promise<void> {
    const labels = { [LABEL]: user };
    await docker("POST", "/volumes/create", {
      Name: nameOf(user),
      Driver: "local",
      // A cota vale desde a criação. Em um volume que já existe, o Docker mantém a original.
      DriverOpts: settings.diskGb ? { size: `${settings.diskGb}G` } : {},
      Labels: labels,
    });
    await docker("POST", `/containers/create?name=${nameOf(user)}`, {
      Image: settings.image,
      Labels: labels,
      Hostname: "lume",
      HostConfig: {
        ...resources(limits),
        NetworkMode: "none",
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        PidsLimit: settings.pids,
        Init: true,
        IpcMode: "private",
        RestartPolicy: { Name: "no" },
        LogConfig: { Type: "local", Config: { "max-size": "5m", "max-file": "2" } },
        Tmpfs: { "/tmp": "rw,nosuid,nodev,size=1g,mode=1777" },
        Mounts: [
          { Type: "volume", Source: nameOf(user), Target: "/home/agent" },
          {
            Type: "volume",
            Source: settings.socketsVolume,
            Target: "/run/lume",
            ReadOnly: true,
            VolumeOptions: { Subpath: user, NoCopy: true },
          },
        ],
        ...(settings.runtime ? { Runtime: settings.runtime } : {}),
      },
    });
  }

  const removeContainer = (user: string) =>
    docker("DELETE", `/containers/${nameOf(user)}?force=true`).catch(ignore(404));

  return {
    /** Falha já na subida, com um texto claro, em vez de no primeiro uso de um funcionário. */
    async check(): Promise<void> {
      await docker("GET", `/images/${encodeURIComponent(settings.image)}/json`).catch((error: unknown) => {
        ignore(404)(error);
        throw new Error(`Imagem ${settings.image} não encontrada. Rode: docker compose --profile build build`);
      });
      if (!settings.diskGb) return;
      const probe = "lume-quota-check";
      await docker("POST", "/volumes/create", { Name: probe, Driver: "local", DriverOpts: { size: "1G" } }).catch(
        (error: unknown) => {
          ignore(400)(error);
          throw new Error(
            "O Docker deste servidor não aplica cota de disco: os dados dele precisam estar em XFS com pquota. " +
              "Para rodar sem limite de disco por usuário, defina LUME_DISK_GB=off.",
          );
        },
      );
      await docker("DELETE", `/volumes/${probe}`);
    },

    /** Deixa o container no ar com estes limites. Com `replace`, troca o que foi criado com uma imagem antiga. */
    async ensure(user: string, limits: Limits, replace: boolean): Promise<{ started: boolean }> {
      let current = await inspect(user);
      if (current && replace) {
        const image = await docker<{ Id: string }>("GET", `/images/${encodeURIComponent(settings.image)}/json`);
        if (image.Id !== current.Image) {
          await removeContainer(user);
          current = null;
        }
      }
      if (!current) await create(user, limits);
      else {
        const wanted = resources(limits);
        if (current.HostConfig.NanoCpus !== wanted.NanoCpus || current.HostConfig.Memory !== wanted.Memory) {
          await docker("POST", `/containers/${current.Id}/update`, wanted);
        }
        if (current.State.Running) return { started: false };
      }
      await docker("POST", `/containers/${nameOf(user)}/start`);
      return { started: true };
    },

    async stop(user: string): Promise<void> {
      await docker("POST", `/containers/${nameOf(user)}/stop?t=${STOP_SECONDS}`).catch(ignore(304, 404));
    },

    /** Apaga o container e todos os arquivos do usuário. */
    async remove(user: string): Promise<void> {
      await removeContainer(user);
      await docker("DELETE", `/volumes/${nameOf(user)}`).catch(ignore(404));
    },

    async stopAll(): Promise<void> {
      const filters = encodeURIComponent(JSON.stringify({ label: [LABEL] }));
      const running = await docker<{ Id: string }[]>("GET", `/containers/json?filters=${filters}`);
      await Promise.all(
        running.map(({ Id }) => docker("POST", `/containers/${Id}/stop?t=${STOP_SECONDS}`).catch(ignore(304, 404))),
      );
    },
  };
}

export type Containers = ReturnType<typeof createContainers>;
