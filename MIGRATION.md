# Migration: flannel + kube-proxy + MetalLB + Traefik → Cilium

This branch replaces four components with Cilium (and a Gateway API Gateway):

| Before | After |
|---|---|
| flannel (CNI) | Cilium |
| k3s kube-proxy | Cilium kube-proxy replacement |
| MetalLB (LoadBalancer IPs, L2) | Cilium LB-IPAM + L2 announcements |
| Traefik (ingress, ACME) | Cilium Gateway API (`gateway/main`) + cert-manager |

**Why this is not just a merge:** Argo CD syncs from `main`, but the CNI is a
property of the k3s server itself. The node must be switched to Cilium *by hand*
first (Stage 1); merging the PR (Stage 2) then lets Argo take over Cilium and
do the rest. Merging before Stage 1 would install Cilium next to flannel.

## Read this first

- **Plan a window.** Stage 1 takes the whole cluster down for roughly 10–15
  minutes (reboot + CNI swap, single node). Pi-hole is the LAN's DNS, so the
  house loses DNS meanwhile — set a secondary DNS on the DHCP server (e.g.
  `1.1.1.1`) beforehand.
- **The node's own DNS may depend on Pi-hole.** Check `resolvectl status`. If it
  does, image pulls fail while the cluster is down — hence the image pre-pull in
  Stage 0.
- **Plain HTTPS is down for ~2–5 minutes after the Stage 2 merge**, until
  cert-manager has issued the first wildcard certificate (Traefik is already gone
  by then).
- **Lost on purpose:** the Traefik dashboard (`traefik.nagelkerke.net`) and
  HTTP/3 on `:443` (Cilium's Envoy has no HTTP/3 support, as far as I could
  find — verify if you rely on it).
- Cilium documents L2 announcements as incompatible with
  `externalTrafficPolicy: Local` (Plex uses it to keep client source IPs). That
  only bites when a Service's pods can sit on a node other than the announcing
  one; on this single node it can't. Revisit when adding a node.

## Before you merge: any app still using a Traefik `IngressRoute`

Traefik and its CRDs are removed, so every `IngressRoute` must be an
`HTTPRoute` by merge time. This branch converted all existing ones, including
`deployments/heyo/`. Any app added later needs the same treatment (see
`deployments/sonarr/httproute.yaml`). Check with:

```bash
grep -rl 'traefik.io' deployments/
```

## Stage 0 — preparation (no disruption)

**1. Gateway API CRDs.** The cluster has v1.1.0; Cilium 1.20 needs v1.6.x
(including `TLSRoute` and `BackendTLSPolicy`). A server-side dry-run against this
cluster succeeded. Applying them now is additive and invisible to running apps;
Argo's `gateway-api-crds` app adopts them later.

```bash
git clone --depth 1 --branch v1.6.3 https://github.com/kubernetes-sigs/gateway-api.git /tmp/gateway-api
kubectl apply --server-side --force-conflicts -f /tmp/gateway-api/config/crd/standard/
kubectl get crd gateways.gateway.networking.k8s.io -o jsonpath='{.metadata.annotations.gateway\.networking\.k8s\.io/bundle-version}{"\n"}'
```

**2. Cloudflare token for cert-manager.** The ClusterIssuer reads it from the
`cert-manager` namespace. Copy the existing one without printing it:

```bash
kubectl -n traefik get secret cloudflare-api-token -o json \
  | jq 'del(.metadata.uid,.metadata.resourceVersion,.metadata.creationTimestamp,.metadata.managedFields,.metadata.annotations,.metadata.ownerReferences) | .metadata.namespace="cert-manager"' \
  | kubectl apply -f -
```

**3. Pre-pull the Cilium images on the node** (so Stage 1 works even with DNS
down). These are the refs from the pinned chart; re-derive them with
`helm template cilium cilium --repo https://helm.cilium.io --version 1.20.5 -n kube-system -f deployments/cilium/values.yaml | grep -E '^\s+image:'`
if the version changed.

```bash
sudo k3s crictl pull quay.io/cilium/cilium:v1.20.5@sha256:aa72499f075ad729947ea91b026218aceba24f1a8e4534bf36b8368c7c561526
sudo k3s crictl pull quay.io/cilium/operator-generic:v1.20.5@sha256:c6e7de6665aa9701db86c4fe46828a75a0d167afe084a9ffb5bce34b2c4fa8c4
sudo k3s crictl pull quay.io/cilium/cilium-envoy:v1.39.6-1794557904-dee711ff0e84b106edd0abcdd71961af1b870359@sha256:bdef13043ebaa7b9dcd8e3a86be41080bb5369e017cd759a12daf89e2b8fafe7
```

**4. Find where the k3s flags live** (they are currently `server --disable
servicelb --disable traefik --write-kubeconfig-mode 0644`):

```bash
sudo cat /etc/rancher/k3s/config.yaml /etc/rancher/k3s/config.yaml.d/* 2>/dev/null
systemctl cat k3s | grep -A6 ExecStart
```

## Stage 1 — switch the node to Cilium (outage window)

**1. Back up k3s state** (SQLite datastore on a single server):

```bash
sudo systemctl stop k3s
sudo cp -a /var/lib/rancher/k3s/server/db /root/k3s-db-backup-$(date +%F)
```

**2. Add the three flags** wherever the existing ones live. In
`/etc/rancher/k3s/config.yaml` the result should look like:

```yaml
write-kubeconfig-mode: "0644"
disable:
  - servicelb
  - traefik
flannel-backend: none
disable-network-policy: true
disable-kube-proxy: true
```

(Don't repeat a flag that is also in the systemd unit.)

**3. Reboot** — this clears flannel's `flannel.1`/`cni0` devices and kube-proxy's
iptables rules, which would otherwise interfere with Cilium.

```bash
sudo reboot
```

The node comes back `NotReady` (no CNI yet) — expected.

**4. Install Cilium by hand** (from your laptop). Same chart + values the Argo
app uses, so Argo adopts it cleanly later:

```bash
helm repo add cilium https://helm.cilium.io && helm repo update
helm install cilium cilium/cilium --version 1.20.5 --namespace kube-system \
  -f deployments/cilium/values.yaml
kubectl -n kube-system rollout status ds/cilium --timeout=5m
kubectl get nodes
kubectl -n kube-system exec ds/cilium -- cilium-dbg status --brief
```

**5. Check that everything came back.** MetalLB and Traefik still run on top of
Cilium at this point, so the LAN should be fully working again:

```bash
kubectl get pods -A | grep -v -E 'Running|Completed'
kubectl get svc -A | grep LoadBalancer
nslookup argocd.nagelkerke.net 192.168.0.240
curl -skI https://argocd.nagelkerke.net | head -3
```

Do not continue until this is healthy. To back out, see *Rollback*.

## Stage 2 — merge the PR

Merge to `main`. Argo then, roughly in wave order:

1. wave 0 — adopts the Gateway API CRDs (`gateway-api-crds`).
2. wave 1 — adopts the Cilium release (`cilium`); prunes MetalLB.
3. wave 2 — applies the LB pool + L2 policy (`cilium-config`) and installs
   cert-manager. From the moment MetalLB is pruned until the pool is applied
   (seconds to a minute) the LoadBalancer IPs are not announced — a short DNS blip.
4. wave 3 — prunes Traefik, freeing `192.168.0.243`.
5. wave 4 — creates the issuers, the wildcard certificate and `gateway/main`,
   which takes over `192.168.0.243`; Pi-hole and Plex re-sync with the new
   `lbipam.cilium.io/*` annotations.

```bash
kubectl -n argocd get applications -w
kubectl -n gateway get gateway,certificate,httproute
kubectl get challenges,orders -A       # while the certificate is being issued
```

## Stage 3 — follow-ups (manual)

- **Home Assistant** (config lives on its PVC, not in Git). Requests now come
  from Cilium's Envoy on the host instead of the Traefik pod. In
  `configuration.yaml`:

  ```yaml
  http:
    use_x_forwarded_for: true
    trusted_proxies:
      - 10.42.0.0/16        # pod CIDR
      - 192.168.0.108/32    # the node (Envoy runs host-networked)
  ```

  If `https://ha.nagelkerke.net` returns 400, HA's log names the offending
  proxy address.
- **cloudflared.** Tunnel hostnames are configured in the Cloudflare dashboard.
  Any origin that pointed at Traefik (`traefik.traefik.svc…` or `…243`) must now
  point at `https://cilium-gateway-main.gateway.svc.cluster.local:443` (set the
  origin server name to the public hostname, or enable "No TLS Verify").
- **Clean up** once Argo shows everything Healthy:

  ```bash
  kubectl -n kube-system delete secret -l owner=helm,name=cilium   # Helm's old release record
  kubectl delete ns metallb-system traefik --ignore-not-found       # CreateNamespace leftovers
  kubectl get crd | grep -E 'metallb|traefik'                       # delete leftovers if unused
  ```

## Verify

```bash
kubectl get ciliumloadbalancerippools,ciliuml2announcementpolicies
kubectl get svc -A | grep LoadBalancer     # .240 (pihole x3), .242 plex, .243 cilium-gateway-main
kubectl -n gateway get gateway main        # PROGRAMMED True, ADDRESS 192.168.0.243
curl -sI http://argocd.nagelkerke.net | head -3        # 301 → https
curl -sI https://plex.nagelkerke.net/ | head -3        # 302 → /web
curl -sI https://pihole.nagelkerke.net/ | head -3      # 302 → /admin
```

Also check by hand: Plex shows LAN clients as *local* (source IP preserved), DNS
works from a LAN client, an Immich upload and the Home Assistant websocket
(dashboard live-updates) work through the Gateway.

## Rollback

- **Before the merge** (only Stage 1 done): `helm uninstall cilium -n kube-system`;
  revert the three flags in the k3s config; `sudo rm -f /etc/cni/net.d/*cilium*`;
  `sudo reboot`. k3s regenerates flannel and kube-proxy on boot.
- **After the merge:** `git revert` the merge commit on `main` (Argo restores
  MetalLB/Traefik; the `cilium` Application has no cascade finalizer, so
  removing it leaves the running Cilium untouched), then do the node-level
  steps above. Never delete the Cilium DaemonSet by hand while the node still
  runs Cilium — that cuts off all pod networking.
