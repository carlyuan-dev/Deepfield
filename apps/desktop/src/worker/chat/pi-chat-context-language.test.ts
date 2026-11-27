import { expect, it } from "vitest";
import type { AgentWorkerRequest } from "@deepfield/contracts";
import { createPiChatContextPreparer } from "./pi-chat-context.js";
import { validateFinalAnswer } from "../agent/pi-message-utils.js";

it("anchors automatic and initial visible output instructions to the real human message", () => {
  for (const prompt of ["请加入这些公司", "Trusted host event: recognition completed"]) {
    const request = { requestId: "r", prompt, context: { conversationId: "c", systemPrompt: "", messages: [], humanPrompt: "请加入这些公司" }, toolAccess: { network: "disabled" } } as unknown as AgentWorkerRequest;
    const context = createPiChatContextPreparer("main_agent", request, () => {})({ api: "openai-completions", provider: "test", id: "test" } as never);
    expect(context.basePromptParts.join("\n")).toContain("工具前说明、计划、进度、确认问题和最终回答");
    expect(context.basePromptParts.join("\n")).toContain("真实人类消息使用中文");
    expect(context.finalizationPromptParts.join("\n")).toContain("用户明确要求另一输出语言时遵从该要求");
  }
  expect(validateFinalAnswer("Hello", "请用英文回答", false)).toEqual({ ok: true, text: "Hello" });
});

it('keeps Coding language, evidence and summary boundaries in initial and final context for Chinese and non-Chinese requests', () => {
  for (const humanPrompt of ['请修复这个问题', 'Please fix this issue']) {
    const request = { requestId: 'r', prompt: '宿主恢复事件', context: { conversationId: 'c', systemPrompt: '', messages: [{ role: 'user', content: 'historical requirement', timestamp: 1 }], humanPrompt,
      coding: { workspaceId: 'w', generation: 'g', name: 'project', editable: true } }, toolAccess: { network: 'disabled' } } as unknown as AgentWorkerRequest;
    const context = createPiChatContextPreparer('main_agent', request, () => {})({ api: 'openai-completions', provider: 'test', id: 'test' } as never);
    const text = context.basePromptParts.join('\n');
    expect(text).toContain('当前修改和测试无需重复准备业务表单');
    expect(text).toContain('仅据真实工具回执判断');
    expect(text).toContain('退出码为零不等于');
    expect(text).toContain('未完成或未验证');
    expect(text).toContain('不授新权限');
    expect(text).toContain('缺失内容不补成既往约定或完成事项');
    expect(context.messages).toMatchObject([{ role: 'user', content: 'historical requirement' }]);
    if (humanPrompt.includes('Please')) {
      expect(text).toContain('real human message');
      expect(context.finalizationPromptParts.join('\n')).toContain('requests another language');
      expect(text).not.toContain('真实人类消息使用中文');
    } else {
      expect(text).toContain('真实人类消息使用中文');
      expect(context.finalizationPromptParts.join('\n')).toContain('用户明确要求另一输出语言时遵从该要求');
    }
    const child = createPiChatContextPreparer('child_agent', request, () => {})({ api: 'openai-completions', provider: 'test', id: 'test' } as never);
    expect(child.basePromptParts.join('\n')).toContain('仅据真实工具回执判断');
    expect(child.finalizationPromptParts).toEqual([]);
    expect(child.onMessageEnd).toBeUndefined();
  }
});


it('selects only proven product-owned blocks and preserves an identical protected sentence', () => {
  const input = { requestId: 'r', prompt: '请修复', context: { conversationId: 'c', systemPrompt: 'same sentence\nsame sentence', productSystemPromptBlocks: [{ source: 'deepfield.main.chat', text: 'same sentence' }, { source: 'custom', text: 'same sentence' }], messages: [], coding: { workspaceId: 'w', generation: 'g', name: 'fixture', editable: true } }, toolAccess: { network: 'disabled' } } as unknown as AgentWorkerRequest;
  const prepared = createPiChatContextPreparer('main_agent', input, () => {})({ api: 'openai-completions', provider: 'test', id: 'test' } as never);
  expect(prepared.codingSystemPrompt).toBe('same sentence');
  expect(input.context.systemPrompt).toBe('same sentence\nsame sentence');
  input.context.coding!.editable = false;
  expect(createPiChatContextPreparer('main_agent', input, () => {})({} as never).codingSystemPrompt).toBeUndefined();
  expect(createPiChatContextPreparer('capability', input, () => {})({} as never).codingSystemPrompt).toBeUndefined();
});
