(function () {
    "use strict";

    var RECONNECT_DEBOUNCE_MS = 1000;
    var MOVE_DEBOUNCE_MS = 500;
    var PATCH_THROTTLE_MS = 300;
    var DISPATCH_DELAY_MS = 120;

    var DefaultSettings = {
        reconnect: true,
        autoUndeafen: true,
        autoUnmute: true,
        moveToPinned: true,
        autoPinCurrent: true
    };

    var lastChannelId = null;
    var pinnedChannelId = null;
    var expectedChannelId = null;

    var userInitiatedDisconnect = false;
    var userDisconnectAt = 0;
    var isPluginMoving = false;

    var lastReconnectAt = 0;
    var lastMoveBackAt = 0;
    var lastUndeafenAt = 0;
    var lastUnmuteAt = 0;

    var UserStore = null;
    var SelectedChannelStore = null;
    var ChannelActions = null;
    var RestAPI = null;
    var PluginRef = null;

    function getVcFollowState() {
        try {
            var st = typeof globalThis !== "undefined" ? globalThis.__VC_FOLLOW_STATE__ : null;
            if (st && st.active && st.targetUserId) return st;
        } catch (_e) {}
        return null;
    }

    function showToastMessage(keySuffix, message) {
        setTimeout(function () {
            try {
                var ToastActionCreators = valenced.discord.actions.ToastActionCreators;
                if (ToastActionCreators && typeof ToastActionCreators.open === "function") {
                    ToastActionCreators.open("DONTCONTROLME_" + keySuffix + "_" + Date.now(), {
                        text: message
                    });
                }
            } catch (_e) {}
        }, 0);
    }

    function getSettings(storage) {
        try {
            if (storage && storage.cache) {
                return Object.assign({}, DefaultSettings, storage.cache);
            }
        } catch (_e) {}
        return DefaultSettings;
    }

    function pluginSelectVoiceChannel(channelId, toastKey, toastMsg) {
        if (!channelId) return;
        setTimeout(function () {
            if (!ChannelActions || typeof ChannelActions.selectVoiceChannel !== "function") {
                return;
            }
            if (getVcFollowState()) {
                return;
            }
            isPluginMoving = true;
            try {
                ChannelActions.selectVoiceChannel(channelId);
                if (toastMsg) {
                    showToastMessage(toastKey || "ACTION", toastMsg);
                }
            } catch (err) {
                if (PluginRef && typeof PluginRef.reportError === "function") {
                    PluginRef.reportError(err);
                }
            } finally {
                setTimeout(function () {
                    isPluginMoving = false;
                }, 250);
            }
        }, DISPATCH_DELAY_MS);
    }

    function handleVoiceChannelSelect(payload) {
        if (isPluginMoving || !payload) return;
        var targetId = payload.channelId || null;

        if (!targetId) {
            userInitiatedDisconnect = true;
            userDisconnectAt = Date.now();
            lastChannelId = null;
            pinnedChannelId = null;
            expectedChannelId = null;
        } else {
            userInitiatedDisconnect = false;
            expectedChannelId = targetId;
            lastChannelId = targetId;
            pinnedChannelId = targetId;
        }
    }

    function handleVoiceStateUpdate(voiceStates, storage) {
        if (!Array.isArray(voiceStates) || !UserStore || typeof UserStore.getCurrentUser !== "function") return;

        var currentUser = UserStore.getCurrentUser();
        if (!currentUser || !currentUser.id) return;
        var myId = currentUser.id;

        var myVoiceState = null;
        for (var i = 0; i < voiceStates.length; i++) {
            if (voiceStates[i] && voiceStates[i].userId === myId) {
                myVoiceState = voiceStates[i];
                break;
            }
        }

        if (!myVoiceState) return;

        var cfg = getSettings(storage);
        var now = Date.now();
        var currentChannelId = myVoiceState.channelId || null;

        // While VC Follow is actively following someone, let VC Follow manage channel movement/reconnect
        var followState = getVcFollowState();
        if (followState) {
            if (currentChannelId) {
                pinnedChannelId = currentChannelId;
                lastChannelId = currentChannelId;
                expectedChannelId = currentChannelId;
            }
        } else {
            // 1. Disconnected from voice channel (channelId is null/undefined)
            if (!currentChannelId) {
                if (userInitiatedDisconnect && now - userDisconnectAt < 5000) {
                    lastChannelId = null;
                    pinnedChannelId = null;
                    return;
                }

                var reconnectTarget = pinnedChannelId || lastChannelId;
                if (cfg.reconnect && reconnectTarget && now - lastReconnectAt > RECONNECT_DEBOUNCE_MS) {
                    lastReconnectAt = now;
                    pluginSelectVoiceChannel(reconnectTarget, "RECONNECT", "Reconnected to voice channel!");
                }
                return;
            }

            userInitiatedDisconnect = false;

            // Accept user-initiated channel switches
            if (expectedChannelId && currentChannelId === expectedChannelId) {
                expectedChannelId = null;
                lastChannelId = currentChannelId;
                if (cfg.autoPinCurrent) {
                    pinnedChannelId = currentChannelId;
                }
            } else if (!lastChannelId) {
                lastChannelId = currentChannelId;
                if (cfg.autoPinCurrent && !pinnedChannelId) {
                    pinnedChannelId = currentChannelId;
                }
            } else {
                // 2. Pull back if moved by someone else
                var anchorChannel = pinnedChannelId || lastChannelId;
                if (cfg.moveToPinned && anchorChannel && currentChannelId !== anchorChannel) {
                    if (now - lastMoveBackAt > MOVE_DEBOUNCE_MS) {
                        lastMoveBackAt = now;
                        pluginSelectVoiceChannel(anchorChannel, "MOVED_BACK", "Pulled back to your voice channel!");
                    }
                    return;
                }
            }
        }

        // 3. Auto-undeafen and auto-unmute (scheduled outside Flux dispatch)
        if (myVoiceState.guildId && RestAPI && typeof RestAPI.patch === "function") {
            var patchBody = {};
            var needsPatch = false;

            if (cfg.autoUndeafen && myVoiceState.deaf && now - lastUndeafenAt > PATCH_THROTTLE_MS) {
                patchBody.deaf = false;
                lastUndeafenAt = now;
                needsPatch = true;
            }

            if (cfg.autoUnmute && myVoiceState.mute && now - lastUnmuteAt > PATCH_THROTTLE_MS) {
                patchBody.mute = false;
                lastUnmuteAt = now;
                needsPatch = true;
            }

            if (needsPatch) {
                var guildId = myVoiceState.guildId;
                setTimeout(function () {
                    try {
                        var req = RestAPI.patch({
                            url: "/guilds/" + guildId + "/members/" + myId,
                            body: patchBody
                        });
                        if (req && typeof req.catch === "function") {
                            req.catch(function () {});
                        }
                        if (patchBody.deaf === false && patchBody.mute === false) {
                            showToastMessage("UNMUTE_UNDEAFEN", "Unmuted and undeafened!");
                        } else if (patchBody.deaf === false) {
                            showToastMessage("UNDEAFEN", "Automatically undeafened!");
                        } else if (patchBody.mute === false) {
                            showToastMessage("UNMUTE", "Automatically unmuted!");
                        }
                    } catch (_e) {}
                }, 40);
            }
        }
    }

    function SettingsComponent(props) {
        var React = valenced.react.React;
        var PageComp = valenced.components.Page;
        var Design = valenced.discord.design.Design;

        var storage = props && props.api ? props.api.jsonStorage : null;
        var state = Object.assign({}, DefaultSettings, storage && typeof storage.use === "function" ? storage.use() : {});

        var Stack = Design.Stack;
        var TableRowGroup = Design.TableRowGroup;
        var TableSwitchRow = Design.TableSwitchRow;
        var TableRow = Design.TableRow;

        function toggle(key) {
            if (!storage || typeof storage.set !== "function") return;
            var patch = {};
            patch[key] = !state[key];
            storage.set(patch);
        }

        var currentVc = SelectedChannelStore && typeof SelectedChannelStore.getVoiceChannelId === "function"
            ? SelectedChannelStore.getVoiceChannelId()
            : null;

        var pinGroup = TableRow
            ? React.createElement(
                TableRowGroup,
                { title: "Pinned Channel" },
                React.createElement(TableRow, {
                    label: pinnedChannelId ? "Unpin Voice Channel" : "Pin Current Voice Channel",
                    subLabel: pinnedChannelId
                        ? "Pinned channel ID: " + pinnedChannelId
                        : (currentVc ? "Tap to pin your active voice channel (" + currentVc + ")" : "Join a voice channel first to pin it"),
                    onPress: function () {
                        if (pinnedChannelId) {
                            pinnedChannelId = null;
                            showToastMessage("UNPIN", "Voice channel unpinned");
                        } else if (currentVc) {
                            pinnedChannelId = currentVc;
                            lastChannelId = currentVc;
                            showToastMessage("PIN", "Pinned current voice channel");
                        } else {
                            showToastMessage("NO_VC", "Join a voice channel first");
                        }
                    }
                })
            )
            : null;

        return React.createElement(
            PageComp,
            null,
            React.createElement(
                Stack,
                { spacing: 24 },
                React.createElement(
                    TableRowGroup,
                    { title: "Protection" },
                    React.createElement(TableSwitchRow, {
                        label: "Auto Reconnect",
                        subLabel: "Reconnect if someone disconnects you (stays off if you leave)",
                        value: !!state.reconnect,
                        onValueChange: function () { toggle("reconnect"); }
                    }),
                    React.createElement(TableSwitchRow, {
                        label: "Auto Undeafen",
                        subLabel: "Automatically remove server-deafen (requires permission)",
                        value: !!state.autoUndeafen,
                        onValueChange: function () { toggle("autoUndeafen"); }
                    }),
                    React.createElement(TableSwitchRow, {
                        label: "Auto Unmute",
                        subLabel: "Automatically remove server-mute (requires permission)",
                        value: !!state.autoUnmute,
                        onValueChange: function () { toggle("autoUnmute"); }
                    }),
                    React.createElement(TableSwitchRow, {
                        label: "Anti-Move",
                        subLabel: "Pull back if moved by someone else (lets you switch freely)",
                        value: !!state.moveToPinned,
                        onValueChange: function () { toggle("moveToPinned"); }
                    }),
                    React.createElement(TableSwitchRow, {
                        label: "Auto-Pin Joined Channel",
                        subLabel: "Track the voice channel you join automatically",
                        value: !!state.autoPinCurrent,
                        onValueChange: function () { toggle("autoPinCurrent"); }
                    })
                ),
                pinGroup
            )
        );
    }

    return {
        default: plugin({
            jsonStorage: {
                load: true,
                default: DefaultSettings
            },

            start: function (ctx) {
                var cleanup = ctx.cleanup;
                var jsonStorage = ctx.jsonStorage;
                var p = ctx.plugin;
                PluginRef = p;

                var getModules = valenced.modules.finders.getModules;
                var withProps = valenced.modules.finders.filters.withProps;
                var onFluxEventDispatched = valenced.discord.flux.onFluxEventDispatched;

                cleanup(getModules(withProps("getCurrentUser", "getUser"), function (m) { UserStore = m; }, { max: 1 }));
                cleanup(getModules(withProps("get", "post", "patch", "del"), function (m) { RestAPI = m; }, { max: 1 }));
                cleanup(getModules(withProps("disconnect", "selectVoiceChannel"), function (m) { ChannelActions = m; }, { max: 1 }));

                cleanup(getModules(withProps("getVoiceChannelId", "getChannelId"), function (m) {
                    SelectedChannelStore = m;
                    try {
                        var activeId = m.getVoiceChannelId();
                        if (activeId) {
                            lastChannelId = activeId;
                            var cfg = getSettings(jsonStorage);
                            if (cfg.autoPinCurrent && !pinnedChannelId) {
                                pinnedChannelId = activeId;
                            }
                        }
                    } catch (_e) {}
                }, { max: 1 }));

                cleanup(onFluxEventDispatched("VOICE_CHANNEL_SELECT", function (payload) {
                    try {
                        handleVoiceChannelSelect(payload);
                    } catch (err) {
                        if (p && typeof p.reportError === "function") p.reportError(err);
                    }
                    return payload;
                }));

                cleanup(onFluxEventDispatched("VOICE_STATE_UPDATES", function (payload) {
                    try {
                        if (payload && payload.voiceStates) {
                            handleVoiceStateUpdate(payload.voiceStates, jsonStorage);
                        }
                    } catch (err) {
                        if (p && typeof p.reportError === "function") p.reportError(err);
                    }
                    return payload;
                }));
            },

            stop: function () {
                lastChannelId = null;
                pinnedChannelId = null;
                expectedChannelId = null;
                userInitiatedDisconnect = false;
                isPluginMoving = false;
                lastReconnectAt = 0;
                lastMoveBackAt = 0;
                lastUndeafenAt = 0;
                lastUnmuteAt = 0;
                PluginRef = null;
            },

            SettingsComponent: SettingsComponent
        })
    };
})();
