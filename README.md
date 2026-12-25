# eshu — GitOps homelab on k3s

This repository is the single source of truth for a k3s homelab, managed by
Argo CD using the **app-of-apps** pattern. Argo CD manages itself, and one root
Application deploys everything else.

## Structure

```
.
├── app-of-apps.yaml          # Root Application — deploys every applications/*/application.yaml
├── renovate.json5            # Renovate config (dependency update PRs)
├── applications/             # One Argo CD Application per component (the "what")
│   ├── argocd/               #   Argo CD (self-managed)
│   ├── backup/               #   Nightly offsite backup (restic → Hetzner Object Storage)
│   ├── cloudflared/          #   Cloudflare Tunnel (public access to selected services)
│   ├── cilium/               #   Cilium (CNI, kube-proxy replacement, LoadBalancer, Gateway API controller)
│   ├── cilium-config/        #   Cilium LB IP pool + L2 announcement policy
│   ├── gateway-api-crds/     #   Gateway API CRDs (upstream standard channel)
│   ├── cert-manager/         #   cert-manager (Let's Encrypt via Cloudflare DNS-01)
│   ├── external-secrets/     #   External Secrets Operator (secrets from Bitwarden)
│   ├── external-secrets-config/ # ClusterSecretStore for Bitwarden Secrets Manager
│   ├── gateway/              #   Shared Gateway, wildcard Certificate, ClusterIssuers
│   ├── nvidia-device-plugin/ #   NVIDIA device plugin (GPU scheduling)
│   ├── homeassistant/        #   Home Assistant (home automation)
│   ├── immich/               #   Immich photo library (+ dedicated Postgres)
│   ├── pihole/               #   Pi-hole DNS
│   ├── plex/                 #   Plex Media Server (GPU transcoding)
│   ├── glasshouse-marquee/   #   Plex's Continue Watching for the TV's home screen
│   ├── sonarr/               #   Sonarr (TV)          → media namespace
│   ├── radarr/               #   Radarr (movies)      → media namespace
│   ├── seerr/                #   Seerr (requests)     → media namespace
│   ├── snapshot-controller/  #   Volume snapshot CRDs + controller
│   ├── topolvm/              #   TopoLVM (LVM volumes with snapshots, for app data)
│   ├── volsync/              #   VolSync (per-app volume backups to Hetzner)
│   ├── sabnzbd/              #   SABnzbd (usenet)     → media namespace
│   ├── recyclarr/            #   TRaSH Guides sync (CronJob) → media namespace
│   └── renovate/             #   Renovate operator
└── deployments/              # Helm values + extra manifests per component (the "how")
    └── <app>/
        ├── values.yaml       #   Helm chart values
        └── httproute.yaml    #   Gateway API HTTPRoute (where applicable)
```

The split is deliberate: `applications/` holds the Argo CD `Application` objects
(which chart, which version), while `deployments/` holds the per-app
configuration those Applications point at via a multi-source `$values` reference.

## How it fits together

- **app-of-apps** (`app-of-apps.yaml`) watches `applications/**/application.yaml`
  and creates one Argo CD `Application` per directory.
- Each `Application` has `syncPolicy.automated` with `prune` + `selfHeal`, so the
  cluster continuously converges to what is in Git on the `main` branch.
- **Sync waves** order the rollout:
  - **Wave 0**: Gateway API CRDs (and every app without a wave)
  - **Wave 1**: Cilium, NVIDIA device plugin
  - **Wave 2**: Cilium IP pool / L2 policy, cert-manager, snapshot controller
  - **Wave 3**: External Secrets Operator, TopoLVM, VolSync
  - **Wave 4**: Bitwarden secret store, Gateway (issuers, wildcard certificate, the shared Gateway),
    Pi-hole, Plex, Renovate and the other apps that need secrets
  Argo CD is configured (see `deployments/argocd/values.yaml`) to consider child
  Application health, so a wave waits for the previous one to become Healthy.
- **Cilium** is the CNI, replaces kube-proxy, hands out LoadBalancer IPs from
  a pool (`192.168.0.240-250`) and announces them on the LAN via ARP (L2
  announcements). It replaces flannel, kube-proxy and MetalLB.
- **The Gateway** (`gateway/main`, a Cilium Gateway API Gateway) terminates TLS
  with one wildcard `*.nagelkerke.net` certificate that cert-manager obtains
  through a Cloudflare DNS-01 challenge, and redirects all plain HTTP to HTTPS.
  Services only declare an `HTTPRoute` that attaches to its `https` listener.

Services are reachable at `https://<app>.nagelkerke.net` (argocd, pihole,
plex, renovate, ...), resolved by Pi-hole's custom DNS to the Gateway's
LoadBalancer IP (`192.168.0.243`).

## Prerequisites

- A running k3s cluster with `kubectl` access, started **without** its bundled
  networking so Cilium can take over (see step 1 of the bootstrap)
- `helm`, `yq` and `git` on the machine you bootstrap from
- This repo pushed to `https://github.com/Alexnagel/eshu` (`main` branch)
- An NVIDIA GPU + drivers on the node named `eshu` (for Plex transcoding)

## Bootstrap

### 1. Install Cilium (CNI) — before anything else

Cilium is the cluster network, so no pod (including Argo CD) can start without
it. Argo CD adopts the release afterwards (`applications/cilium`).

Start k3s without flannel, kube-proxy and its network policy controller, e.g. in
`/etc/rancher/k3s/config.yaml`, then reboot the node:

```yaml
write-kubeconfig-mode: "0644"
disable:
  - servicelb
  - traefik
flannel-backend: none
disable-network-policy: true
disable-kube-proxy: true
```

Then install the Gateway API CRDs and Cilium, using the versions pinned in the
Application files so the two never drift:

```bash
GWAPI=$(yq '.spec.source.targetRevision' applications/gateway-api-crds/application.yaml)
git clone --depth 1 --branch "$GWAPI" https://github.com/kubernetes-sigs/gateway-api.git /tmp/gateway-api
kubectl apply --server-side --force-conflicts -f /tmp/gateway-api/config/crd/standard/

CILIUM=$(yq '.spec.sources[0].targetRevision' applications/cilium/application.yaml)
helm repo add cilium https://helm.cilium.io && helm repo update
helm install cilium cilium/cilium --version "$CILIUM" --namespace kube-system \
  -f deployments/cilium/values.yaml
kubectl -n kube-system rollout status ds/cilium --timeout=5m
kubectl get nodes   # Ready
```

If the node's DNS depends on Pi-hole (which only exists once the cluster is up),
pre-pull the Cilium images first (`sudo k3s crictl pull <image>`; list them with
`helm template cilium cilium/cilium --version "$CILIUM" -f deployments/cilium/values.yaml | grep image:`).

### 2. Install Argo CD

```bash
kubectl create namespace argocd
kubectl apply -n argocd -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl wait --for=condition=available --timeout=300s deployment/argocd-server -n argocd
```

### 3. Create the required secrets

App secrets live in Bitwarden Secrets Manager. The External Secrets Operator
syncs them into the cluster, using the `externalsecret.yaml` in each
`deployments/<app>/`. Only what ESO itself or Argo CD needs is created by hand:

| Secret | Namespace | Purpose |
|--------|-----------|---------|
| `bitwarden-access-token` | `external-secrets` | Key `token`: access token of the Bitwarden machine account |
| `eshu-repo` | `argocd` | Repo access (only if the repo is private) |

```bash
kubectl create namespace external-secrets
# zsh: prompts for the token, so it stays out of the shell history
read -rs "T?Token: " && kubectl -n external-secrets create secret generic bitwarden-access-token --from-literal=token="$T"; unset T
```

These must exist in the Bitwarden project, each with a unique name:

| Bitwarden secret | Kubernetes Secret (namespace) | Purpose |
|------------------|-------------------------------|---------|
| `cloudflare-api-token` | `cloudflare-api-token` (`cert-manager`) | Cloudflare DNS-01 token for ACME TLS |
| `cloudflared-token` | `cloudflared-token` (`cloudflared`) | Cloudflare Tunnel connector token (public access) |
| `pihole-password` | `pihole-password` (`pihole`) | Pi-hole admin password |
| `immich-db-password` | `immich-db` (`immich`) | Immich Postgres password (same as compose `.env`) |
| `recyclarr-radarr`, `recyclarr-sonarr`, `recyclarr-server` | `recyclarr-api-keys` (`media`) | Radarr and Sonarr API keys, and a random server key (≥32 chars: `openssl rand -hex 32`) |
| `glasshouse-plex-token` | `glasshouse-marquee` (`glasshouse-marquee`) | Plex account token for the TV's Continue Watching row (`node deployments/glasshouse-marquee/login.mjs`) |
| `renovate-app-id`, `renovate-installation-id`, `renovate-private-key` | `renovate-github-app` (`renovate`) | GitHub App creds for the Renovate operator |
| `renovate-ghcr-token` | `renovate-ghcr` (`renovate`) | Classic GitHub token with only `read:packages`, so Renovate's ghcr.io lookups are not rate limited |
| `restic-aws-access-key-id`, `restic-aws-secret-access-key`, `restic-password` | `restic-s3` (`backup`) | Hetzner S3 key and restic password. Without the password the backups are unreadable |

Pods that read a secret as an environment variable need a restart to pick up a
changed value.

### 4. Create the storage pool for TopoLVM

App data lives on LVM thin volumes in the free space of the node's `ubuntu-vg`.
Create the pool once, on the node (`sudo vgs` shows the free space):

```bash
sudo apt install thin-provisioning-tools
sudo lvcreate --type thin-pool -L 60G -n k8s-thin ubuntu-vg
```

Keep an eye on how full it is (`Data%` and `Meta%` in `sudo lvs`): when the pool
runs out, writes fail on every volume. Grow it with
`sudo lvextend -L +20G ubuntu-vg/k8s-thin`.

### 5. Deploy the root Application

```bash
kubectl apply -f app-of-apps.yaml
```

Argo CD takes over management of itself and rolls out every component in
sync-wave order.

### 6. Access the Argo CD UI

```bash
# Initial admin password
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath="{.data.password}" | base64 -d
```

Once the Gateway and Pi-hole are up, browse to `https://argocd.nagelkerke.net`
(user `admin`).

## Dependency updates

[Renovate](https://docs.renovatebot.com/) runs in-cluster via the renovate
operator and opens grouped update PRs on weekends (`renovate.json5`). It tracks
Argo CD chart versions, Helm values, container image tags, and GitHub Actions.
Major updates are never auto-merged. The Dependency Dashboard issue tracks
everything pending.

## CI

`.github/workflows/qualify.yaml` runs on every PR and push to `main`:
- **super-linter** validates YAML and GitHub Actions workflows
- the Renovate config is validated whenever `renovate.json5` changes

## Managing applications

To add a component:

1. Create `applications/<name>/application.yaml` (copy an existing one).
2. Add `deployments/<name>/values.yaml` (and `httproute.yaml` if it needs
   ingress: an `HTTPRoute` with `parentRefs` → `gateway/main`, `sectionName: https`).
3. Commit and push to `main` — Argo CD detects and deploys it automatically.

## Troubleshooting

```bash
# Application status
kubectl get applications -n argocd
kubectl describe application <app-name> -n argocd

# LoadBalancer Service has no EXTERNAL-IP / IP not reachable
kubectl get ciliumloadbalancerippools,ciliuml2announcementpolicies
kubectl get svc -A | grep LoadBalancer
kubectl -n kube-system exec ds/cilium -- cilium-dbg status --brief

# Home Assistant returns 400 behind the Gateway: its HTTP settings are managed in
# the HA UI (Settings > System > Network > HTTP server). Trust X-Forwarded-For
# and list the pod CIDR (10.42.0.0/16) and the node IP as trusted proxies.

# Secrets not syncing from Bitwarden
kubectl get clustersecretstore
kubectl get externalsecret -A

# Gateway / certificate problems
kubectl -n gateway get gateway,httproute,certificate
kubectl get httproute -A
kubectl -n gateway describe certificate wildcard-nagelkerke-net
kubectl get challenges,orders -A
```

## Cleanup

```bash
kubectl delete application app-of-apps -n argocd
# wait for children to be pruned, then:
kubectl delete namespace argocd gateway cert-manager pihole plex renovate
```
