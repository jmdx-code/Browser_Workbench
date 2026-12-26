import * as M from './mcp-context.js';

export function createPluginTools(deps: M.WorkbenchMcpDependencies): M.McpToolDefinition[] {
  return [
    M.reg(
      'wb_plugin_list',
      '列出工作台已加载的热插拔插件、状态、权限及注册的可复用原子能力。',
      '',
      async () => {
        const host = deps.getPluginHost?.();
        M.req(host, 'PLUGIN_HOST_UNAVAILABLE', '插件宿主尚未初始化', 503);
        return await host.overview();
      },
      { readOnly: true },
    ),
    M.reg(
      'wb_plugin_invoke',
      '调用已启用插件注册的标准化原子能力（如 chrome-ocr-translate:ocr-image、post-exporter:export-single 等）。',
      'capabilityId:s:能力ID（如 chrome-ocr-translate:ocr-image）|input:o:传入该能力的参数对象',
      async (a) => {
        const host = deps.getPluginHost?.();
        M.req(host, 'PLUGIN_HOST_UNAVAILABLE', '插件宿主尚未初始化', 503);
        const capabilityId = M.strArg(a.capabilityId);
        M.req(capabilityId, 'INVALID_CAPABILITY_ID', '请提供 capabilityId');
        const result = await host.invokeCapability(capabilityId, a.input ?? {});
        return { ok: true, capabilityId, result };
      },
      { req: 'capabilityId', openWorld: true },
    ),
  ];
}
