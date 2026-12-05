import type { Bot, Context } from "grammy";

import { deliverArtifacts } from "./artifact-delivery.js";
import { buildOutputInstructions, outboxPath } from "./attachments.js";
import { ensureOutDir } from "./artifacts.js";
import {
  type AgentMessagePhase,
  type ClaudePromptInput,
  type ClaudeSessionCallbacks,
  type ClaudeSessionService,
} from "./claude-session.js";
import type { ClaudyConfig } from "./config.js";
import { parseContextKey, type TelegramContextKey } from "./context-key.js";
import { dialogTitleSource } from "./dialog-title.js";
import { applyLinkReplacements, BOT_UPLOAD_LIMIT_BYTES, planLinkedFiles, sendLinkedFiles } from "./linked-files.js";
import { rewindCallback, rewindTargets } from "./rewind-ui.js";
import { buildTurnFooter, cachedClaudeUsage, mergeKeyboards, type TurnFooter } from "./turn-footer.js";
import { friendlyErrorText } from "./error-messages.js";
import { FinalAnswerStream } from "./final-answer-stream.js";
import { escapeHTML, PREMIUM_EMOJI, renderPremiumEmojiMarkdown } from "./format.js";
import { LiveTurnMessage } from "./live-turn-message.js";
import type { ManagedBotService } from "./managed-bots.js";
import type { RuntimeJob, RuntimeJobStore } from "./runtime-jobs.js";
import { requireWithinDirectory } from "./security.js";
import type { SessionRegistry } from "./session-registry.js";
import { buildRestartRecoveryInput } from "./task-recovery.js";
import { formatError, sendTextMessage } from "./telegram-api.js";
import type { TelegramInteractionController } from "./telegram-interactions.js";

export interface TaskRunnerOptions {
  bot: Bot<Context>;
  config: ClaudyConfig;
  registry: SessionRegistry;
  runtimeJobs: RuntimeJobStore;
  managedBots?: ManagedBotService;
  setProcessing: (contextKey: TelegramContextKey, processing: boolean) => void;
  isShuttingDown: () => boolean;
  interactions: TelegramInteractionController;
}

export class TaskRunner {
  private readonly activeSteerWorklogs = new Map<TelegramContextKey, () => void>();

  constructor(private readonly options: TaskRunnerOptions) {}

  markSteered(contextKey: TelegramContextKey): void {
    this.activeSteerWorklogs.get(contextKey)?.();
  }

  async run(
    job: RuntimeJob,
    session: ClaudeSessionService,
    recovering: boolean,
  ): Promise<void> {
    const { contextKey, chatId } = job;
    const messageThreadId = parseContextKey(contextKey).messageThreadId;
    const requestedOutDir = job.outDir ?? outboxPath(job.workspace, job.turnId ?? job.id);
    const outDir = requireWithinDirectory(requestedOutDir, job.workspace, "output directory");
    try {
      await ensureOutDir(outDir);
    } catch (error) {
      await sendTextMessage(
        this.options.bot.api,
        chatId,
        `<b>Не удалось подготовить выдачу файлов:</b> ${escapeHTML(friendlyErrorText(error))}`,
        {
          fallbackText: `Не удалось подготовить выдачу файлов: ${friendlyErrorText(error)}`,
          messageThreadId,
        },
      );
      return;
    }

    this.options.setProcessing(contextKey, true);
    const userInput = recovering ? buildRestartRecoveryInput(job) : job.userInput;
    const titleSource = dialogTitleSource(job.userInput);
    const promptInput = withOutputInstructions(userInput, outDir);
    const draftChatId = job.privateChat && !recovering ? chatId : undefined;
    const liveMessage = new LiveTurnMessage({
      bot: this.options.bot,
      chatId,
      contextKey,
      messageThreadId,
      existingMessageId: job.liveMessageId,
      initialStatus: job.liveMessageId ? "working" : undefined,
      startedAt: job.liveMessageId
        ? Date.parse(job.createdAt)
        : job.startedAt ? Date.parse(job.startedAt) : undefined,
      onMessageReady: async (messageId) => {
        job.liveMessageId = messageId;
        await this.options.runtimeJobs.patch(job.id, { liveMessageId: messageId });
      },
    });
    if (recovering) {
      liveMessage.commentary(
        "restart-recovery",
        "Клоди перезапустился. Восстанавливаю задачу и продолжаю с места остановки.",
      );
    }
    const finalAnswer = new FinalAnswerStream({
      bot: this.options.bot,
      chatId,
      messageThreadId,
      draftChatId,
      draftId: Math.max(1, job.updateId),
    });
    let finalized = false;
    let interrupted = false;
    let managedBotAction: Awaited<ReturnType<ManagedBotService["prepareFinalAction"]>>;
    const appendSteerWorklog = (): void => liveMessage.markSteered();
    this.activeSteerWorklogs.set(contextKey, appendSteerWorklog);

    const callbacks: ClaudeSessionCallbacks = {
      onTextDelta: () => {},
      onAgentMessageDelta: (messageId, _delta, fullText, phase: AgentMessagePhase) => {
        if (phase === "final_answer") finalAnswer.update(fullText);
        else liveMessage.commentary(messageId, fullText);
      },
      onAgentMessageComplete: (messageId, text, phase: AgentMessagePhase) => {
        if (phase === "final_answer" || phase === null) {
          finalAnswer.update(text);
          if (phase === null) liveMessage.removeCommentary(messageId);
        } else {
          liveMessage.commentary(messageId, text);
        }
      },
      onToolStart: (toolName, toolCallId) => liveMessage.toolStarted(toolName, toolCallId),
      onToolEnd: (toolCallId, isError) => liveMessage.toolFinished(toolCallId, isError),
      onAgentEnd: (status) => {
        interrupted = status === "interrupted";
      },
      onRequestUserInput: async (params) => {
        liveMessage.setWaiting("answer");
        try {
          return await this.options.interactions.requestUserInput(contextKey, chatId, params);
        } finally {
          liveMessage.resumeWorking();
        }
      },
      onRequestApproval: async (method, params) => {
        liveMessage.setWaiting("approval");
        try {
          return await this.options.interactions.requestApproval(contextKey, chatId, method, params);
        } finally {
          liveMessage.resumeWorking();
        }
      },
      onRequestPlanApproval: async (plan) => {
        liveMessage.setWaiting("approval");
        try {
          return await this.options.interactions.requestPlanApproval(contextKey, chatId, plan);
        } finally {
          liveMessage.resumeWorking();
        }
      },
      onSubagentCount: (count) => liveMessage.setSubagentCount(count),
    };

    try {
      await liveMessage.start();
      if (job.resumeThreadId && session.getInfo().threadId !== job.resumeThreadId) {
        await session.resumeThread(job.resumeThreadId, job.workspace);
        this.options.registry.updateMetadata(contextKey, session);
      }
      if (!(await this.ensureActiveThread(job, session))) return;
      const threadId = await session.ensureThreadId();
      if (job.resumeThreadId !== threadId) {
        job.resumeThreadId = threadId;
        await this.options.runtimeJobs.patch(job.id, { resumeThreadId: threadId });
        this.options.registry.updateMetadata(contextKey, session);
      }
      await session.prompt(promptInput, callbacks);
      this.options.registry.updateMetadata(contextKey, session, { titleSource });
      const activeThreadId = session.getInfo().threadId;
      if (activeThreadId) {
        managedBotAction = await this.options.managedBots?.prepareFinalAction(activeThreadId);
        void this.options.registry.ensureDialogTitle(contextKey, activeThreadId, titleSource)
          .catch((error) => {
            console.warn(
              `Failed to generate title for dialog ${activeThreadId}:`,
              error instanceof Error ? error.message : String(error),
            );
          });
      }
      finalized = true;
      await liveMessage.finish(interrupted);
      const command = typeof job.userInput !== "string" && job.userInput.rawCommand
        ? job.userInput.text?.trim().split(/\s+/u)[0]
        : undefined;
      const answer = finalAnswer.getText().trim()
        || (managedBotAction ? "Бот готов к созданию. Нажми кнопку ниже." : "")
        || (command && !interrupted ? `Готово: \`${command}\` выполнена.` : "");
      const footer = answer ? await this.buildFooter(contextKey, session) : undefined;
      // Files the answer links to are sent right after it; folders are not.
      const linked = await planLinkedFiles(answer, {
        workspace: session.getCurrentWorkspace(),
        allowedRoots: this.options.config.approvedDirectories,
        maxBytes: this.options.config.telegramLocalMode ? this.options.config.maxFileSize : BOT_UPLOAD_LIMIT_BYTES,
        outDir,
      }).catch((error) => {
        console.warn("Failed to resolve linked files:", error instanceof Error ? error.message : String(error));
        return undefined;
      });
      const shownAnswer = linked ? applyLinkReplacements(answer, linked.replacements) : answer;
      const finalText = footer?.text ? `${shownAnswer}\n\n${footer.text}` : shownAnswer;
      const messageIds = await finalAnswer.deliver(
        finalText,
        mergeKeyboards(managedBotAction?.keyboard, footer?.keyboard),
      );
      const buttonMessageId = messageIds.at(-1);
      if (managedBotAction && buttonMessageId) {
        await this.options.managedBots?.markDelivered(managedBotAction.requestId, buttonMessageId);
      }
      if (linked && (linked.files.length > 0 || linked.skipped.length > 0)) {
        await sendLinkedFiles(this.options.bot.api, chatId, linked, messageThreadId);
      }
      await liveMessage.deleteCompletedIfEmpty();
    } catch (error) {
      if (this.options.isShuttingDown()) throw error;
      if (finalized) {
        console.error("Claude prompt error after finalization:", formatError(error));
      } else {
        finalized = true;
        try {
          await liveMessage.fail();
          await finalAnswer.deliver(renderPromptFailure(finalAnswer.getText(), error).trim());
        } catch (telegramError) {
          console.error("Failed to send error message to Telegram:", telegramError);
        }
      }
    } finally {
      liveMessage.dispose();
      await finalAnswer.stopDraftUpdates();
      if (this.activeSteerWorklogs.get(contextKey) === appendSteerWorklog) {
        this.activeSteerWorklogs.delete(contextKey);
      }
      if (!this.options.isShuttingDown()) {
        try {
          await deliverArtifacts(
            this.options.bot.api,
            this.options.config,
            chatId,
            outDir,
            messageThreadId,
          );
        } catch (artifactError) {
          console.error("Failed to deliver artifacts:", artifactError);
        }
      }
      this.options.setProcessing(contextKey, false);
    }
  }

  /** Model, reasoning, context and limits under the answer, with «↩️ Откатить» when files changed. */
  private async buildFooter(
    contextKey: TelegramContextKey,
    session: ClaudeSessionService,
  ): Promise<TurnFooter | undefined> {
    try {
      const changes = session.getLastTurnChanges();
      const usage = await cachedClaudeUsage();
      const draft = buildTurnFooter({
        status: session.getStatus(),
        usage,
        changedFiles: changes?.changedFiles ?? [],
        timezone: this.options.config.automationTimezone,
      });
      if (!changes || draft.changedFiles.length === 0) return draft;
      const id = rewindTargets.register(contextKey, { ...changes, changedFiles: draft.changedFiles });
      return buildTurnFooter({
        status: session.getStatus(),
        usage,
        changedFiles: draft.changedFiles,
        rewindCallback: rewindCallback(id),
        timezone: this.options.config.automationTimezone,
      });
    } catch (error) {
      console.warn("Failed to build answer footer:", error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  private async ensureActiveThread(
    job: RuntimeJob,
    session: ClaudeSessionService,
  ): Promise<boolean> {
    if (session.hasActiveThread()) return true;
    try {
      await session.newThread();
      this.options.registry.updateMetadata(job.contextKey, session);
      return true;
    } catch (error) {
      await sendTextMessage(
        this.options.bot.api,
        job.chatId,
        escapeHTML(`Не удалось создать тред: ${friendlyErrorText(error)}`),
        {
          fallbackText: `Не удалось создать тред: ${friendlyErrorText(error)}`,
          messageThreadId: parseContextKey(job.contextKey).messageThreadId,
        },
      );
      return false;
    }
  }
}

function withOutputInstructions(input: ClaudePromptInput, outDir: string): ClaudePromptInput {
  const outputInstructions = buildOutputInstructions(outDir);
  if (typeof input === "string") return { text: input, stagedFileInstructions: outputInstructions };
  if (input.stagedFileInstructions?.includes(outDir)) return input;
  return {
    ...input,
    stagedFileInstructions: [input.stagedFileInstructions, outputInstructions]
      .filter((value): value is string => Boolean(value))
      .join("\n\n"),
  };
}

function renderPromptFailure(accumulatedText: string, error: unknown): string {
  const message = friendlyErrorText(error);
  const marker = renderPremiumEmojiMarkdown(PREMIUM_EMOJI.sad, "😕");
  return accumulatedText.trim()
    ? `${accumulatedText.trim()}\n\n${marker} ${message}`
    : `${marker} ${message}`;
}

function promptText(input: ClaudePromptInput): string | undefined {
  return typeof input === "string" ? input : input.text;
}
