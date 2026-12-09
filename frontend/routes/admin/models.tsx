import { createFileRoute } from "@richie-router/react";
import { useMemo, useState } from "react";
import { apiErrorMessage } from "../../lib/api-error";
import { IconBrain, IconDatabase, IconFlask, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { MODEL_PROVIDERS, type ModelProvider } from "@/shared/model-contract";
import { REASONING_MODE_LABELS, REASONING_MODES, resolveReasoningProfile, type ReasoningEffort, type ReasoningMode } from "@/shared/reasoning";
import { api, queryClient } from "../../api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

type Form = {
  provider: ModelProvider; modelId: string; name: string; description: string; input: string; output: string;
  cacheWrite5m: string; cacheWrite1h: string; cacheRead: string;
  context: string; maxOutput: string; region: string; thinking: boolean; cache: boolean; enabled: boolean;
  reasoningMode: ReasoningMode; defaultEffort: ReasoningEffort | "default";
};
const blank: Form = { provider: "bedrock", modelId: "", name: "", description: "", input: "0", output: "0", cacheWrite5m: "", cacheWrite1h: "", cacheRead: "", context: "", maxOutput: "32000", region: "", thinking: false, cache: false, enabled: true, reasoningMode: "auto", defaultEffort: "default" };
const PROVIDER_LABELS: Record<ModelProvider, string> = { bedrock: "Amazon Bedrock", vertex: "Google Vertex AI" };
const providerOf = (provider: string): ModelProvider => provider === "vertex" ? "vertex" : "bedrock";
const EFFORT_LABELS: Record<ReasoningEffort, string> = { none: "None (thinking off)", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
export const Route = createFileRoute("/admin/models")({ component: Models });

function Models() {
  const { data } = api.adminListModels.useQuery({ queryKey: ["adminListModels"], queryData: {} });
  const models = data?.payload ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<Form>(blank);
  const [testPrompt, setTestPrompt] = useState("Reply with OK");
  const [testResult, setTestResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = api.adminCreateModel.useMutation(); const update = api.adminUpdateModel.useMutation(); const remove = api.adminDeleteModel.useMutation(); const test = api.adminTestModel.useMutation();
  const open = (model?: typeof models[number]) => {
    setEditing(model?.id ?? "new"); setTestResult(null); setError(null);
    setForm(model ? {
      provider: providerOf(model.provider), modelId: model.modelId, name: model.name, description: model.description ?? "", input: String(model.inputPricePerMTok), output: String(model.outputPricePerMTok),
      cacheWrite5m: model.cacheWrite5mPricePerMTok == null ? "" : String(model.cacheWrite5mPricePerMTok), cacheWrite1h: model.cacheWrite1hPricePerMTok == null ? "" : String(model.cacheWrite1hPricePerMTok), cacheRead: model.cacheReadPricePerMTok == null ? "" : String(model.cacheReadPricePerMTok),
      context: String(model.contextWindow ?? ""), maxOutput: String(model.maxOutputTokens), region: model.region ?? "", thinking: model.thinking, cache: model.managedCache, enabled: model.enabled,
      reasoningMode: model.reasoningMode, defaultEffort: model.defaultReasoningEffort ?? "default",
    } : blank);
  };
  // Empty optional fields are sent as null, so clearing a field in the dialog clears it on save.
  const body = () => ({
    provider: form.provider, modelId: form.modelId.trim(), name: form.name.trim(), description: form.description.trim() || null,
    inputPricePerMTok: Number(form.input), outputPricePerMTok: Number(form.output),
    cacheWrite5mPricePerMTok: form.cacheWrite5m ? Number(form.cacheWrite5m) : null,
    cacheWrite1hPricePerMTok: form.cacheWrite1h ? Number(form.cacheWrite1h) : null,
    cacheReadPricePerMTok: form.cacheRead ? Number(form.cacheRead) : null,
    contextWindow: form.context ? Number(form.context) : null, maxOutputTokens: Number(form.maxOutput), region: form.region.trim() || null,
    thinking: form.thinking, managedCache: form.provider === "bedrock" && form.cache, enabled: form.enabled,
    reasoningMode: form.reasoningMode, defaultReasoningEffort: form.defaultEffort === "default" ? null : form.defaultEffort,
  });
  const vertex = form.provider === "vertex";
  const profile = useMemo(() => resolveReasoningProfile(form.modelId, form.reasoningMode), [form.modelId, form.reasoningMode]);
  const effortOptions: ReasoningEffort[] = [...new Set<ReasoningEffort>(["none", ...profile.efforts, ...(form.defaultEffort === "default" ? [] : [form.defaultEffort])])];
  const save = async () => {
    setError(null);
    try {
      if (editing === "new") await create.mutateAsync({ body: body() }); else await update.mutateAsync({ params: { id: editing! }, body: body() });
      setEditing(null); await queryClient.invalidateQueries({ queryKey: ["adminListModels"] }); await queryClient.invalidateQueries({ queryKey: ["getModels"] });
    } catch (reason) { setError(apiErrorMessage(reason, "Could not save model")); }
  };
  const runTest = async () => {
    setError(null); setTestResult(null);
    try {
      const result = await test.mutateAsync({ body: { modelId: form.modelId, prompt: testPrompt, inputPricePerMTok: Number(form.input), outputPricePerMTok: Number(form.output), region: form.region || undefined, provider: form.provider } });
      if (result.status >= 400) throw new Error("Model test failed");
      setTestResult(`${result.payload.response || "(empty response)"} · ${result.payload.inputTokens} input / ${result.payload.outputTokens} output tokens · $${result.payload.cost.toFixed(6)}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Model test failed"); }
  };
  return <div className="space-y-4"><div className="flex items-center justify-between"><div><h1 className="text-2xl font-semibold">Models</h1><p className="text-sm text-muted-foreground">The enabled Amazon Bedrock and Google Vertex AI catalog and pricing are shared by the API and playground.</p></div><Button onClick={() => open()}><IconPlus />Add model</Button></div>
    {error && <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
    <div className="rounded-lg border overflow-x-auto"><table className="w-full min-w-[900px] text-sm"><thead className="bg-muted/50"><tr><th className="text-left p-3">Model</th><th className="text-left">Provider</th><th className="text-left">Model ID</th><th>Input / MTok</th><th>Output / MTok</th><th>Region / location</th><th>Features</th><th>Status</th><th /></tr></thead><tbody>{models.map((model) => <tr key={model.id} className="border-t"><td className="p-3 font-medium">{model.name}</td><td>{PROVIDER_LABELS[providerOf(model.provider)]}</td><td className="font-mono text-xs">{model.modelId}</td><td className="text-center">${model.inputPricePerMTok}</td><td className="text-center">${model.outputPricePerMTok}</td><td className="text-center">{model.region || "default"}</td><td><div className="flex justify-center gap-2">{model.thinking && <span title={`Reasoning: ${REASONING_MODE_LABELS[model.reasoningMode]}${model.defaultReasoningEffort ? ` · default effort ${model.defaultReasoningEffort}` : ""}`}><IconBrain size={16} /></span>}{model.managedCache && <IconDatabase size={16} />}</div></td><td className="text-center"><Badge variant={model.enabled ? "default" : "secondary"}>{model.enabled ? "Enabled" : "Disabled"}</Badge></td><td className="p-2"><Button variant="ghost" size="icon" title="Edit model" onClick={() => open(model)}><IconPencil /></Button><Button variant="ghost" size="icon" title="Delete model" onClick={async () => { if (!window.confirm(`Delete ${model.name}?`)) return; setError(null); try { await remove.mutateAsync({ params: { id: model.id } }); await queryClient.invalidateQueries({ queryKey: ["adminListModels"] }); await queryClient.invalidateQueries({ queryKey: ["getModels"] }); } catch (reason) { setError(apiErrorMessage(reason, "Could not delete model")); } }}><IconTrash /></Button></td></tr>)}</tbody></table></div>
    <Dialog open={!!editing} onOpenChange={(value) => !value && setEditing(null)}><DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"><DialogHeader><DialogTitle>{editing === "new" ? "Add model" : "Edit model"}</DialogTitle></DialogHeader><div className="grid gap-4 sm:grid-cols-2">
      <Field label="Provider"><Select value={form.provider} onValueChange={(value) => setForm({ ...form, provider: value as ModelProvider })}><SelectTrigger className="w-full" aria-label="Provider"><SelectValue /></SelectTrigger><SelectContent>{MODEL_PROVIDERS.map((provider) => <SelectItem key={provider} value={provider}>{PROVIDER_LABELS[provider]}</SelectItem>)}</SelectContent></Select></Field><Field label="Display name"><Input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
      <div className="sm:col-span-2"><Field label={vertex ? "Vertex AI model ID" : "Bedrock model ID"}><Input value={form.modelId} placeholder={vertex ? "gemini-4-neon" : "anthropic.claude-…, inference profile or ARN"} onChange={(event) => setForm({ ...form, modelId: event.target.value })} /></Field></div>
      <div className="sm:col-span-2"><Field label="Description"><Textarea value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></Field></div>
      <Field label="Input $/MTok"><Input type="number" min="0" step="0.000001" value={form.input} onChange={(event) => setForm({ ...form, input: event.target.value })} /></Field><Field label="Output $/MTok"><Input type="number" min="0" step="0.000001" value={form.output} onChange={(event) => setForm({ ...form, output: event.target.value })} /></Field>
      <Field label="Cache write 5m $/MTok"><Input type="number" min="0" step="0.000001" value={form.cacheWrite5m} onChange={(event) => setForm({ ...form, cacheWrite5m: event.target.value })} /></Field><Field label="Cache write 1h $/MTok"><Input type="number" min="0" step="0.000001" value={form.cacheWrite1h} onChange={(event) => setForm({ ...form, cacheWrite1h: event.target.value })} /></Field>
      <Field label="Cache read $/MTok"><Input type="number" min="0" step="0.000001" value={form.cacheRead} onChange={(event) => setForm({ ...form, cacheRead: event.target.value })} /></Field><Field label={vertex ? "Vertex location override" : "AWS region override"}><Input value={form.region} placeholder={vertex ? "Uses configured default location when empty" : "Uses configured default when empty"} onChange={(event) => setForm({ ...form, region: event.target.value })} /></Field>
      <Field label="Context window"><Input type="number" min="1" value={form.context} onChange={(event) => setForm({ ...form, context: event.target.value })} /></Field><Field label="Max output tokens"><Input type="number" min="1" value={form.maxOutput} onChange={(event) => setForm({ ...form, maxOutput: event.target.value })} /></Field>
      <div className="flex flex-wrap gap-4 sm:col-span-2">{(vertex ? ["thinking", "enabled"] as const : ["thinking", "cache", "enabled"] as const).map((key) => <label key={key} className="flex items-center gap-2 text-sm capitalize"><input className="size-4 accent-primary" type="checkbox" checked={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.checked })} />{key === "cache" ? "Managed cache" : key === "thinking" ? "Reasoning / effort" : key}</label>)}</div>
      {form.thinking && <div className="grid gap-4 rounded-lg border p-4 sm:col-span-2 sm:grid-cols-2">
        <Field label="Reasoning control"><Select value={form.reasoningMode} onValueChange={(value) => setForm({ ...form, reasoningMode: value as ReasoningMode })}><SelectTrigger className="w-full" aria-label="Reasoning control"><SelectValue /></SelectTrigger><SelectContent>{REASONING_MODES.map((mode) => <SelectItem key={mode} value={mode}>{REASONING_MODE_LABELS[mode]}</SelectItem>)}</SelectContent></Select></Field>
        <Field label="Default effort"><Select value={form.defaultEffort} onValueChange={(value) => setForm({ ...form, defaultEffort: value as Form["defaultEffort"] })}><SelectTrigger className="w-full" aria-label="Default effort"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="default">Model default (request decides)</SelectItem>{effortOptions.map((effort) => <SelectItem key={effort} value={effort}>{EFFORT_LABELS[effort]}</SelectItem>)}</SelectContent></Select></Field>
        <p className="text-xs text-muted-foreground sm:col-span-2" data-testid="reasoning-profile">{profile.detected ? `Detected ${profile.label}` : form.reasoningMode === "auto" ? "Model ID not recognized: uses Claude thinking budgets. Choose a control explicitly for inference profile ARNs" : `Using ${profile.label}`} · effort levels: {profile.efforts.join(", ")}. Requests may send reasoning_effort to override the default.</p>
      </div>}
      <div className="space-y-2 rounded-lg border p-4 sm:col-span-2"><Label>Test model before saving</Label><div className="flex gap-2"><Input value={testPrompt} onChange={(event) => setTestPrompt(event.target.value)} /><Button variant="outline" onClick={() => void runTest()} disabled={test.isPending || !form.modelId.trim()}><IconFlask />Test</Button></div>{testResult && <p className="text-sm text-green-700 dark:text-green-400">{testResult}</p>}</div>
    </div><DialogFooter><Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button><Button onClick={() => void save()} disabled={!form.modelId.trim() || !form.name.trim() || create.isPending || update.isPending}>Save model</Button></DialogFooter></DialogContent></Dialog>
  </div>;
}
function Field({ label, children }: { label: string; children: React.ReactNode }) { return <div className="space-y-1.5"><Label>{label}</Label>{children}</div>; }
