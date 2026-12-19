import { callNativeMethod } from '@valenced/modules/native';

const PLUGIN_ID = 'com.lifawaz.voice-message-downloader';
const DEFAULTS = Object.freeze({ folderName: '' });
const VOICE_FLAG = 1 << 13;
const CDN_URL = /^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:attachments|ephemeral-attachments)\//i;
const MAX_FILENAME_LENGTH = 140;

const asError = error => error && typeof error.message === 'string' ? error.message : String(error);

function showToast(key, text, unscopedRef) {
  setTimeout(() => {
    try {
      const api = unscopedRef || (typeof valenced !== 'undefined' ? valenced : null);
      const Toasts = api?.discord?.actions?.ToastActionCreators;
      if (Toasts && typeof Toasts.open === 'function') {
        Toasts.open(`VMD_${key}_${Date.now()}`, { text });
      } else if (typeof alert === 'function') {
        alert(text);
      }
    } catch (_e) {}
  }, 0);
}

function voiceAttachment(message) {
  if (!message || typeof message.flags !== 'number' || !(message.flags & VOICE_FLAG)) return null;
  if (!Array.isArray(message.attachments) || message.attachments.length !== 1) return null;

  const attachment = message.attachments[0];
  if (!attachment || typeof attachment.content_type !== 'string') return null;
  if (!attachment.content_type.toLowerCase().startsWith('audio/')) return null;

  const url = attachment.url || attachment.proxy_url;
  return typeof url === 'string' && CDN_URL.test(url) ? attachment : null;
}

function messageFrom(props) {
  const candidate = props && (props.message || (props.messageRecord && props.messageRecord.message) ||
    (props.record && props.record.message) || (props.item && props.item.message));
  return candidate && candidate.message && typeof candidate.flags !== 'number' ? candidate.message : candidate;
}

function findSheet(node, ActionSheet, seen) {
  if (!node || typeof node !== 'object' || seen.has(node)) return null;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findSheet(child, ActionSheet, seen);
      if (found) return found;
    }
    return null;
  }

  if (node.type === ActionSheet || node.type &&
    (node.type.displayName === 'ActionSheet' || node.type.name === 'ActionSheet')) return node;

  return findSheet(node.props && node.props.children, ActionSheet, seen);
}

function insertAction(tree, group, ActionSheet) {
  const sheet = findSheet(tree, ActionSheet, new Set());
  if (!sheet) return false;

  const children = [sheet.props && sheet.props.children].flat().filter(Boolean);
  children.push(group);
  sheet.props = Object.assign({}, sheet.props, { children });
  return true;
}

function filenameFor(attachment, messageId) {
  let name = String(attachment.filename || 'voice-message.ogg')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .slice(0, MAX_FILENAME_LENGTH);

  if (!name) name = 'voice-message.ogg';
  if (!/\.[a-z0-9]{2,8}$/i.test(name)) name += '.ogg';

  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '.ogg';
  const suffix = messageId ? String(messageId).replace(/[^a-zA-Z0-9_-]/g, '').slice(-10) : 'audio';
  return stem + '-' + (suffix || 'audio') + ext;
}

function SettingsComponent({ api }) {
  const stored = Object.assign({}, DEFAULTS, api.jsonStorage.use() || {});
  const folderName = typeof stored.folderName === 'string' && stored.folderName
    ? stored.folderName
    : 'Not set';
  const Design = valenced.discord.design.Design;
  const h = valenced.react.React.createElement;

  const chooseFolder = async () => {
    try {
      const name = await callNativeMethod(PLUGIN_ID + '.chooseFolder', []);
      if (!name) return;
      await api.jsonStorage.set({ folderName: name });
      showToast('FOLDER', 'Folder set: ' + name);
    } catch (error) {
      showToast('ERR', asError(error));
    }
  };

  return h(Design.Stack, { spacing: 12 },
    h(Design.TableRowGroup, { title: 'Save folder' },
      h(Design.TableRow, {
        label: 'Folder',
        subLabel: folderName,
        onPress: chooseFolder
      })
    )
  );
}

const options = plugin({
  jsonStorage: { load: true, default: DEFAULTS },

  start({ cleanup, plugin: pluginApi, jsonStorage, unscoped }) {
    callNativeMethod(PLUGIN_ID + '.getFolder', [])
      .then(folderName => {
        if (typeof folderName === 'string' && folderName &&
          (!jsonStorage.cache || jsonStorage.cache.folderName !== folderName)) {
          return jsonStorage.set({ folderName });
        }
      })
      .catch(error => pluginApi.reportError('Could not read saved folder: ' + asError(error)));

    const getModules = unscoped.modules.finders.getModules;
    const withName = unscoped.modules.finders.filters.withName;
    const instead = unscoped.patcher.instead;
    const actionCreators = unscoped.discord.actions.ActionSheetActionCreators;
    const Design = unscoped.discord.design.Design;
    const ActionSheet = Design.ActionSheet;
    const ActionSheetRow = Design.ActionSheetRow;
    const icon = unscoped.utils.discord.lookupGeneratedIconComponent;
    const h = unscoped.react.React.createElement;

    cleanup(getModules(withName('LongPressMessageActionSheet'), module => {
      if (!module || typeof module.default !== 'function') return;

      cleanup(instead(module, 'default', (args, original) => {
        const tree = Reflect.apply(original, undefined, args);

        try {
          const message = messageFrom(args && args[0]);
          const attachment = voiceAttachment(message);
          if (!attachment) return tree;

          const suggestedName = filenameFor(attachment, message.id);
          const group = h(ActionSheetRow.Group, null,
            h(ActionSheetRow, {
              label: 'Download Voice Message',
              icon: h(ActionSheetRow.Icon, { IconComponent: icon('DownloadIcon') }),
              onPress: async () => {
                try {
                  actionCreators.hideActionSheet();

                  const result = await callNativeMethod(PLUGIN_ID + '.saveToFolder', [
                    attachment.url || attachment.proxy_url,
                    suggestedName,
                    attachment.content_type
                  ]);

                  const filename = result && typeof result.filename === 'string' ? result.filename : suggestedName;
                  showToast('SAVED', 'Saved ' + filename, unscoped);
                } catch (error) {
                  const detail = asError(error);
                  pluginApi.reportError('Voice message download failed: ' + detail);
                  showToast('ERR', detail, unscoped);
                }
              }
            })
          );

          if (!insertAction(tree, group, ActionSheet)) {
            pluginApi.reportError('Could not locate long-press action sheet.');
          }
        } catch (error) {
          pluginApi.reportError('Could not add download action: ' + asError(error));
        }

        return tree;
      }));
    }, { returnNamespace: true }));
  },

  SettingsComponent
});

export default options;