"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, Clock3, Loader2, MessageSquare, RefreshCw, User, XCircle } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

// Tipos baseados no contrato da API
type CollectedAccount = {
  id: string;
  telegramUserId: string | null;
  username: string | null;
  displayName: string | null;
  status: string;
  authorizedAt: string | null;
  activeSources: number;
};

type CollectedSource = {
  id: string;
  title: string;
  externalChatId: string;
  active: boolean;
  authStatus: string;
  activatedAt: string | null;
  channelPts: number | null;
  clientAccountId: string;
};

type MessageClassification = {
  category: string;
  confidence: string;
  justification: string;
  review: boolean;
  flags: string[];
};

type CollectedMessage = {
  id: string;
  sourceId: string;
  sourceTitle: string;
  externalMessageId: string;
  sourceDate: string;
  receivedAt: string;
  text: string;
  revisionCount: number;
  classification: MessageClassification;
};

type CollectedPayload = {
  accounts: CollectedAccount[];
  sources: CollectedSource[];
  messages: CollectedMessage[];
};

// Mapeamento de status de conta para labels em português
function getAccountStatusLabel(status: string): string {
  switch (status.toLowerCase()) {
    case "authorized":
      return "Autorizada";
    case "pending":
    case "waiting":
      return "Aguardando";
    case "revoked":
    case "unauthorized":
      return "Revogada";
    default:
      return status;
  }
}

// Mapeamento de status de conexão para labels
function getConnectionStatusLabel(status: string): string {
  switch (status.toLowerCase()) {
    case "active":
      return "Ativa";
    case "paused":
      return "Pausada";
    case "awaiting_authorization":
      return "Aguardando autorização";
    case "awaiting_bot_access":
      return "Aguardando acesso do bot";
    case "unavailable":
      return "Indisponível";
    case "disabled":
      return "Desabilitada";
    case "offline":
      return "Offline";
    case "degraded":
      return "Degradada";
    case "connected":
      return "Conectada";
    default:
      return status;
  }
}

// Variant do Badge com base na categoria
function getCategoryVariant(category: string): "green" | "red" | "blue" | "yellow" | "secondary" {
  switch (category.toUpperCase()) {
    case "GREEN":
      return "green";
    case "RED":
      return "red";
    case "REEMBOLSO":
      return "yellow";
    case "ANULADO":
      return "secondary";
    case "PENDENTE":
      return "blue";
    case "INDETERMINADO":
      return "secondary";
    default:
      return "secondary";
  }
}

// Formatação de data para pt-BR
function formatDateTimeBr(dateString: string | null): string {
  if (!dateString) return "N/D";
  try {
    const date = new Date(dateString);
    if (Number.isNaN(date.getTime())) return "N/D";
    return new Intl.DateTimeFormat("pt-BR", {
      dateStyle: "short",
      timeStyle: "short",
    }).format(date);
  } catch {
    return "N/D";
  }
}

// Formatação de data apenas
function formatDateBr(dateString: string | null): string {
  if (!dateString) return "N/D";
  try {
    const date = new Date(dateString);
    if (Number.isNaN(date.getTime())) return "N/D";
    return new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" }).format(date);
  } catch {
    return "N/D";
  }
}

// Trunca texto de forma limpa
function truncateText(text: string, maxLength: number = 200): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "...";
}

const CATEGORY_FILTERS = [
  "Todas",
  "GREEN",
  "RED",
  "REEMBOLSO",
  "ANULADO",
  "PENDENTE",
  "INDETERMINADO",
];

export function CollectedMessagesPanel() {
  const [data, setData] = useState<CollectedPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>("Todas");
  const [expandedMessages, setExpandedMessages] = useState<Set<string>>(new Set());

  const loadData = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const response = await fetch("/api/internal/telegram/collected", {
        cache: "no-store",
      });

      if (response.status === 401) {
        window.location.assign("/login");
        return;
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(
          errorData.error || errorData.message || "Não foi possível carregar os dados"
        );
      }

      const payload = (await response.json()) as CollectedPayload;
      setData(payload);
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Não foi possível carregar os dados das mensagens coletadas."
      );
      setData(null);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  // Refresh automático (opcional, pode ser desencadeado manualmente)
  const refresh = useCallback(() => {
    void loadData(true);
  }, [loadData]);

  // Filtrar mensagens por categoria
  const filteredMessages = useMemo(() => {
    if (!data) return [];
    if (categoryFilter === "Todas") return data.messages;
    return data.messages.filter(
      (msg) => msg.classification.category.toUpperCase() === categoryFilter
    );
  }, [data, categoryFilter]);

  // Toggle de expansão de mensagem
  const toggleExpand = useCallback((messageId: string) => {
    setExpandedMessages((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(messageId)) {
        newSet.delete(messageId);
      } else {
        newSet.add(messageId);
      }
      return newSet;
    });
  }, []);

  // Contagem de mensagens por categoria
  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    if (!data) return counts;
    CATEGORY_FILTERS.forEach((cat) => (counts[cat] = 0));
    data.messages.forEach((msg) => {
      const cat = msg.classification.category.toUpperCase();
      counts[cat] = (counts[cat] || 0) + 1;
    });
    counts["Todas"] = data.messages.length;
    return counts;
  }, [data]);

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Seção 1: Contas MTProto & Canais Coletados */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <User className="h-5 w-5" />
            Contas MTProto & Canais Coletados
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-slate-500" />
              <span className="ml-2 text-sm text-slate-500">
                Carregando contas e canais...
              </span>
            </div>
          ) : error ? (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-950 dark:bg-red-950/40 dark:text-red-300"
            >
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
              <div>
                <p className="font-medium">Erro ao carregar dados</p>
                <p className="mt-1">{error}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={refresh}
                  className="mt-3 gap-2"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Tentar novamente
                </Button>
              </div>
            </div>
          ) : !data?.accounts && !data?.sources ? (
            <div className="flex flex-col items-center justify-center py-8 text-center">
              <User className="h-10 w-10 text-slate-300 dark:text-slate-700" />
              <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-white">
                Nenhuma conta MTProto configurada
              </h3>
              <p className="mt-2 max-w-md text-xs text-slate-500 dark:text-slate-400">
                Para habilitar a coleta de mensagens via MTProto localmente:
              </p>
              <ol className="mt-3 list-inside list-decimal space-y-1 text-xs text-slate-500 dark:text-slate-400">
                <li>Execute: <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">npm run telegram:mtproto:setup -- keygen</code></li>
                <li>Faça login com suas credenciais MTProto</li>
                <li>Adicione canais com: <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">npm run telegram:mtproto:setup -- add-channel</code></li>
              </ol>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Contas */}
              {data.accounts.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-sm font-medium text-slate-700 dark:text-slate-300">
                    Contas ({data.accounts.length})
                  </h4>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {data.accounts.map((account) => (
                      <Card
                        key={account.id}
                        className="border-slate-200/80 bg-slate-50/50 dark:border-slate-800 dark:bg-slate-900/50"
                      >
                        <CardContent className="p-4">
                          <div className="flex items-start justify-between">
                            <div className="flex-1">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-medium text-slate-900 dark:text-white">
                                  {account.displayName || account.username || `ID: ${account.id.slice(0, 8)}...`}
                                </span>
                                <Badge
                                  variant={
                                    account.status.toLowerCase() === "authorized"
                                      ? "green"
                                      : account.status.toLowerCase() === "revoked"
                                        ? "red"
                                        : "blue"
                                  }
                                  className="text-xs"
                                >
                                  {getAccountStatusLabel(account.status)}
                                </Badge>
                              </div>
                              {account.username && (
                                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                  @{account.username}
                                </p>
                              )}
                              {account.authorizedAt && (
                                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                  <Clock3 className="inline h-3 w-3 mr-1" />
                                  Autorizada em {formatDateBr(account.authorizedAt)}
                                </p>
                              )}
                            </div>
                          </div>
                          <div className="mt-3 flex items-center gap-1">
                            <MessageSquare className="h-3.5 w-3.5 text-slate-500" />
                            <span className="text-xs text-slate-600 dark:text-slate-400">
                              {account.activeSources} {account.activeSources === 1 ? "canal" : "canais"} ativo{account.activeSources !== 1 ? "s" : ""}
                            </span>
                          </div>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </div>
              )}

              {/* Canais */}
              {data.sources.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-sm font-medium text-slate-700 dark:text-slate-300">
                    Canais Coletados ({data.sources.length})
                  </h4>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {data.sources.map((source) => (
                      <Card
                        key={source.id}
                        className="border-slate-200/80 bg-slate-50/50 dark:border-slate-800 dark:bg-slate-900/50"
                      >
                        <CardContent className="p-4">
                          <div className="flex items-start justify-between">
                            <div className="flex-1">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-medium text-slate-900 dark:text-white truncate max-w-[180px]">
                                  {source.title || source.externalChatId}
                                </span>
                                <Badge
                                  variant={
                                    source.active
                                      ? source.authStatus.toLowerCase() === "authorized"
                                        ? "green"
                                        : "blue"
                                      : "secondary"
                                  }
                                  className="text-xs"
                                >
                                  {getConnectionStatusLabel(source.authStatus)}
                                </Badge>
                              </div>
                              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">
                                  {source.externalChatId}
                                </code>
                              </p>
                              {source.activatedAt && (
                                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                  <Clock3 className="inline h-3 w-3 mr-1" />
                                  Ativado em {formatDateBr(source.activatedAt)}
                                </p>
                              )}
                              {source.channelPts !== null && (
                                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                                  PTS: {source.channelPts}
                                </p>
                              )}
                            </div>
                          </div>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Seção 2: Mensagens Coletadas e Classificação */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center sm:justify-between">
          <CardTitle className="flex items-center gap-2 text-lg">
            <MessageSquare className="h-5 w-5" />
            Mensagens Coletadas & Classificação
          </CardTitle>
          <div className="mt-2 flex items-center gap-2 sm:mt-0">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Total: {data ? data.messages.length : 0}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={refresh}
              disabled={loading}
              className="gap-2"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              {loading ? "Atualizando..." : "Atualizar"}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading && !data ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-6 w-6 animate-spin text-slate-500" />
              <span className="ml-2 text-sm text-slate-500">
                Carregando mensagens...
              </span>
            </div>
          ) : error && !data ? (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-950 dark:bg-red-950/40 dark:text-red-300"
            >
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" />
              <p>{error}</p>
            </div>
          ) : !data || data.messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-center">
              <MessageSquare className="h-10 w-10 text-slate-300 dark:text-slate-700" />
              <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-white">
                Nenhuma mensagem coletada ainda
              </h3>
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                As mensagens aparecerão aqui assim que o coletor MTProto 
                processar as primeiras mensagens dos canais autorizados.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Filtro por categoria */}
              <div className="flex flex-wrap gap-2">
                {CATEGORY_FILTERS.map((category) => {
                  const count = categoryCounts[category] || 0;
                  return (
                    <Button
                      key={category}
                      type="button"
                      variant={categoryFilter === category ? "default" : "outline"}
                      size="sm"
                      onClick={() => setCategoryFilter(category)}
                      className="gap-1 text-xs"
                    >
                      {category}
                      {count > 0 && (
                        <Badge
                          variant={categoryFilter === category ? "secondary" : "outline"}
                          className="h-4 px-1.5 text-xs"
                        >
                          {count}
                        </Badge>
                      )}
                    </Button>
                  );
                })}
              </div>

              {/* Lista de mensagens */}
              <div className="space-y-3">
                {filteredMessages.map((message) => {
                  const isExpanded = expandedMessages.has(message.id);
                  const categoryVariant = getCategoryVariant(message.classification.category);
                  const showReviewBadge = message.classification.review;

                  return (
                    <Card
                      key={message.id}
                      className="border-slate-200/80 hover:shadow-md transition-shadow dark:border-slate-800"
                    >
                      <CardContent className="p-4">
                        <div className="flex flex-col gap-3">
                          {/* Header da mensagem */}
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="flex-1">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                                  {message.sourceTitle}
                                </span>
                                <span className="text-xs text-slate-500 dark:text-slate-400">
                                  | {formatDateTimeBr(message.sourceDate)}
                                </span>
                              </div>
                              {message.revisionCount > 1 && (
                                <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                                  {message.revisionCount - 1} revisões
                                </p>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <Badge variant={categoryVariant} className="text-xs">
                                {message.classification.category}
                              </Badge>
                              {showReviewBadge && (
                                <Badge
                                  variant="yellow"
                                  className="text-xs"
                                  title="Requer revisão"
                                >
                                  Revisão
                                </Badge>
                              )}
                            </div>
                          </div>

                          {/* Corpo da mensagem */}
                          <div className="space-y-2">
                            <p
                              className={`text-xs text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-words ${!isExpanded ? "line-clamp-4" : ""}`}
                            >
                              {message.text}
                            </p>
                            {message.text.length > 200 && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => toggleExpand(message.id)}
                                className="text-xs text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300 w-fit"
                              >
                                {isExpanded ? "Mostrar menos" : "Mostrar mais"}
                              </Button>
                            )}
                          </div>

                          {/* Classificação */}
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-3 dark:border-slate-800">
                            <div className="flex flex-wrap items-center gap-3">
                              <div className="flex items-center gap-1 text-xs">
                                <span className="font-medium text-slate-600 dark:text-slate-400">
                                  Confiança:
                                </span>
                                <span className="text-slate-700 dark:text-slate-300">
                                  {message.classification.confidence}
                                </span>
                              </div>
                              {message.classification.flags.length > 0 && (
                                <div className="flex items-center gap-1">
                                  {message.classification.flags.map((flag) => (
                                    <Badge
                                      key={flag}
                                      variant="secondary"
                                      className="text-xs"
                                    >
                                      {flag}
                                    </Badge>
                                  ))}
                                </div>
                              )}
                            </div>
                            {message.classification.justification && (
                              <p
                                className="text-xs text-slate-500 dark:text-slate-400 max-w-[300px] truncate"
                                title={message.classification.justification}
                              >
                                {message.classification.justification}
                              </p>
                            )}
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
