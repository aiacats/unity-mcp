#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// プロジェクトの場所は、起動時に渡されたパス（process.argv[1]）から辿る。
// import.meta.url はジャンクション / シンボリックリンクを解決した実体の場所になるので、
// 1 つの本体を各案件の Packages/ からジャンクションで指す構成だと、全案件が本体の場所（別のプロジェクト）を指してしまう。
// argv[1] は「Packages/com.aiacats.unity-mcp/Server~/index.js」のように .mcp.json に書いた側のパスのまま残る。
const HERE = path.dirname(process.argv[1] ? path.resolve(process.argv[1]) : fileURLToPath(import.meta.url));
const NEWLINE = String.fromCharCode(10);

/** 区切りを "/" に統一し末尾の区切りを落とす。Unity 側 MCPEndpointFile と同じ規則。 */
function normalizePath(p) {
  let r = path.resolve(p).split(path.sep).join('/');
  while (r.endsWith('/')) r = r.slice(0, -1);
  return r;
}

/**
 * この index.js の位置から上方向へ Unity プロジェクトルートを探す。
 * Packages/ 配下でも Assets/ 配下でも同じように見つかる。
 * 打ち切りはファイルシステムのルートに到達したときで、階層数は決め打ちしない。
 */
function findUnityProjectRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'))) return normalizePath(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** capture_views / start_view_recording が共有する引数（Unity 側 ViewHandlerBase.ParseView と同じ名前・既定値） */
const VIEW_PROPERTIES = {
  target: {
    type: 'string',
    description: 'Hierarchy path of the character (its Animator, or a parent with exactly one Animator below). Its renderers decide the default cullingMask.'
  },
  views: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        yaw: { type: 'number', description: 'Degrees around the subject from its front. Positive = camera moves to the subject\'s right.' },
        pitch: { type: 'number', description: 'Degrees up from horizontal. Positive = looking down from above.' }
      }
    },
    description: 'One camera per entry, laid out left to right in one image. Default [{yaw:0,pitch:0}].'
  },
  focusBone: { type: 'string', description: 'HumanBodyBones name the cameras look at (e.g. Head, Chest, RightHand). Default Head.' },
  focusPath: { type: 'string', description: 'Hierarchy path of any Transform to look at instead of focusBone (needed for non-Humanoid rigs).' },
  focusOffset: { type: 'array', items: { type: 'number' }, description: '[right, up, forward] meters added to the focus point, in the subject\'s front frame. E.g. [0, 0.05, 0.1] toward the mouth from Head. Default [0,0,0].' },
  distance: { type: 'number', description: 'Camera distance from the focus point in meters. Default 1.' },
  fov: { type: 'number', description: 'Vertical field of view in degrees. Default 30.' },
  width: { type: 'number', description: 'Whole image width in pixels, split evenly among views (must be divisible by the number of views). Default 720 x number of views.' },
  height: { type: 'number', description: 'Image height in pixels. Default 720.' },
  front: { type: 'string', enum: ['eyes', 'shoulders', 'hips', 'head', 'root', 'world'], description: 'How the subject\'s front is found. eyes = LeftEye/RightEye (default); shoulders / hips = UpperArm or UpperLeg pair; head = shoulders at the first frame then follows the Head bone rotation; root = Animator transform forward; world = +Z. Never switches silently: errors if the bones are missing. The result reports which one was used.' },
  followFront: { type: 'boolean', description: 'Recompute the front every frame so the cameras orbit with the subject (default true). false = keep the first frame\'s front.' },
  cullingMask: { type: 'number', description: 'Camera layer mask. Default = layers of target and all its child renderers (props held in the hand included).' },
  background: { type: 'array', items: { type: 'number' }, description: 'Background [r,g,b] 0..1. Default [0.25,0.25,0.25].' },
  light: { type: 'boolean', description: 'Add a directional light from the front-above, enabled only while these cameras render, hitting every rendering layer (URP UniversalAdditionalLightData.renderingLayers). Default true.' },
  lightIntensity: { type: 'number', description: 'Intensity of that light. Default 1.2.' },
  disableComponents: { type: 'array', items: { type: 'string' }, description: 'Component type names under target to disable while active (e.g. ["OptitrackSkeletonAnimator"] for a live mocap receiver that overrides the Animator). Restored afterwards. Errors if a name matches nothing.' },
  hideObjects: { type: 'array', items: { type: 'string' }, description: 'Hierarchy paths to deactivate while active (e.g. another character standing at the same spot). Restored afterwards.' }
};

/**
 * Claude Code MCP Unity Server
 * Connects to Unity Editor via HTTP REST API
 */
class ClaudeCodeMCPUnityServer {
  constructor() {
    // Unity は 8090 が埋まっていれば 8091.. へ逃げる。固定値で繋ぐと、複数プロジェクトを
    // 同時に開いたときに「別プロジェクトの Unity」を操作してしまうため、接続先は
    // 毎回 endpoint.json から解決し、identity で照合する（getUnityUrl / verifyIdentity）。
    this.projectRoot = findUnityProjectRoot(HERE);
    this.server = new Server(
      {
        name: 'claude-code-mcp-unity',
        version: '1.0.0',
      },
      {
        capabilities: {
          resources: {},
          tools: {},
        },
      }
    );

    this.setupHandlers();
  }

  /** Unity が実際にバインドしたポートを書き出す受け渡しファイル。 */
  endpointFilePath() {
    if (!this.projectRoot) return null;
    return path.join(this.projectRoot, 'Library', 'ClaudeCodeMCP', 'endpoint.json');
  }

  readEndpoint() {
    const f = this.endpointFilePath();
    if (!f) return null;
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return null;   // 未起動・書き込み途中はここへ来る。呼び出し側で明示エラーにする。
    }
  }

  /**
   * 接続先 URL を毎回解決する。固定値を持たないのは、Unity が 8090 を取れず
   * 8091.. へ逃げている場合に、別プロジェクトの Unity を掴んでしまうため。
   */
  async getUnityUrl() {
    const explicit = process.env.MCP_UNITY_HTTP_URL;
    if (explicit) {
      await this.verifyIdentity(explicit);
      return explicit;
    }
    if (!this.projectRoot) {
      throw new Error(
        'Unity プロジェクトルートを特定できません（ProjectSettings/ProjectVersion.txt が見つかりません）。' +
        ' MCP_UNITY_HTTP_URL を明示してください。'
      );
    }
    const ep = this.readEndpoint();
    if (!ep || !ep.port) {
      throw new Error(
        'Unity の MCP サーバーが起動していません。' + NEWLINE +
        '  期待した受け渡しファイル: ' + this.endpointFilePath() + NEWLINE +
        '  Unity Editor で ' + this.projectRoot + ' を開いてください。'
      );
    }
    const url = 'http://localhost:' + ep.port;
    await this.verifyIdentity(url);
    return url;
  }

  /**
   * 接続先がこのプロジェクトの Unity かを毎回確かめる。キャッシュしないのは、
   * Unity の起動順が変わるとポートの持ち主が入れ替わるため。ローカルホストへの
   * 往復 1 回なので、取り違えの危険と釣り合わない。
   */
  async verifyIdentity(url) {
    let json;
    try {
      const res = await fetch(url + '/mcp/identity');
      json = await res.json();
    } catch (e) {
      throw new Error('Unity の MCP サーバー(' + url + ')へ接続できません: ' + e.message);
    }
    // 未知のエンドポイントでも HTTP 200 が返る実装なので、type で判定する
    if (!json || json.type !== 'identity' || !json.data) {
      throw new Error(
        url + ' は Unity MCP の identity を返しませんでした。' +
        'Unity 側のパッケージが古い可能性があります（identity は v1.5.0 で追加）。'
      );
    }
    const actual = normalizePath(json.data.projectPath || '');
    if (this.projectRoot && actual.toLowerCase() !== this.projectRoot.toLowerCase()) {
      throw new Error(
        '接続先の Unity が別プロジェクトのため操作を中止しました。' + NEWLINE +
        '  期待: ' + this.projectRoot + NEWLINE +
        '  実際: ' + actual + '  (' + url + ')' + NEWLINE +
        '  目的のプロジェクトの Unity Editor が起動しているか確認してください。'
      );
    }
  }

  setupHandlers() {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'execute_menu_item',
            description: 'Executes a Unity menu item by path',
            inputSchema: {
              type: 'object',
              properties: {
                menuPath: {
                  type: 'string',
                  description: 'The path to the menu item to execute (e.g. "GameObject/Create Empty")'
                }
              },
              required: ['menuPath']
            }
          },
          {
            name: 'select_gameobject',
            description: 'Sets the selected GameObject in the Unity editor by path or instance ID',
            inputSchema: {
              type: 'object',
              properties: {
                objectPath: {
                  type: 'string',
                  description: 'The path or name of the GameObject to select (e.g. "Main Camera")'
                },
                instanceId: {
                  type: 'number',
                  description: 'The instance ID of the GameObject to select'
                }
              }
            }
          },
          {
            name: 'update_gameobject',
            description: 'Updates properties of a GameObject in the Unity scene by its instance ID or path. Finds inactive objects too. Fails if the object does not exist unless createIfMissing is true. The active-state field is activeSelf (not isActive); unknown fields are rejected rather than ignored.',
            inputSchema: {
              type: 'object',
              properties: {
                objectPath: {
                  type: 'string',
                  description: 'The path of the GameObject in the hierarchy to update (alternative to instanceId)'
                },
                instanceId: {
                  type: 'number',
                  description: 'The instance ID of the GameObject to update'
                },
                createIfMissing: {
                  type: 'boolean',
                  default: false,
                  description: 'Create the GameObject at objectPath when it does not exist. Off by default so a wrong path fails loudly instead of leaving a stray empty object in the scene.'
                },
                gameObjectData: {
                  type: 'object',
                  description: 'An object containing the fields to update on the GameObject. If the GameObject does not exist at objectPath, it will be created.',
                  properties: {
                    name: {
                      type: 'string',
                      description: 'New name for the GameObject'
                    },
                    activeSelf: {
                      type: 'boolean',
                      description: 'Set the active state of the GameObject (GameObject.SetActive(value))'
                    },
                    tag: {
                      type: 'string',
                      description: 'New tag for the GameObject'
                    },
                    layer: {
                      type: 'integer',
                      description: 'New layer for the GameObject'
                    },
                    isStatic: {
                      type: 'boolean',
                      description: 'Set the static state of the GameObject (GameObject.isStatic = value)'
                    }
                  }
                }
              },
              required: ['gameObjectData']
            }
          },
          {
            name: 'update_component',
            description: 'Updates component fields on a GameObject or adds it to the GameObject if it does not contain the component',
            inputSchema: {
              type: 'object',
              properties: {
                objectPath: {
                  type: 'string',
                  description: 'The path of the GameObject in the hierarchy to update (alternative to instanceId)'
                },
                instanceId: {
                  type: 'number',
                  description: 'The instance ID of the GameObject to update'
                },
                componentName: {
                  type: 'string',
                  description: 'The name of the component to update or add'
                },
                componentData: {
                  type: 'object',
                  description: 'An object containing the fields to update on the component (optional)'
                }
              },
              required: ['componentName']
            }
          },
          {
            name: 'send_console_log',
            description: 'Sends console log messages to the Unity console',
            inputSchema: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description: 'The message to display in the Unity console'
                },
                type: {
                  type: 'string',
                  description: 'The type of message (info, warning, error) - defaults to info (optional)'
                }
              },
              required: ['message']
            }
          },
          {
            name: 'get_console_logs',
            description: 'Retrieves logs from the Unity Console window itself (survives domain reloads, matches what the Console shows, cleared by clear_console). Returns the newest logs: skips `offset` entries counting back from the newest, then returns up to `limit` entries in chronological order (the last item is the newest). Collapse / type filters / search text of the Console window are ignored while reading.',
            inputSchema: {
              type: 'object',
              properties: {
                logType: {
                  type: 'string',
                  enum: ['info', 'warning', 'error'],
                  description: 'The type of logs to retrieve (info, warning, error) - defaults to all logs if not specified'
                },
                limit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 500,
                  description: 'Maximum number of logs to return (defaults to 50, max 500 to avoid token limits)'
                },
                offset: {
                  type: 'integer',
                  minimum: 0,
                  description: 'Number of newest entries to skip, for paging back to older logs (defaults to 0 = start from the newest)'
                },
                includeStackTrace: {
                  type: 'boolean',
                  description: 'Whether to include stack trace in logs. Always set to false to save 80-90% tokens, unless you specifically need stack traces for debugging. Default: true (except info logs in resource)'
                }
              }
            }
          },
          {
            name: 'add_package',
            description: 'Adds a package to the Unity Package Manager (UnityEditor.PackageManager.Client.Add, run on the main thread). Resolution is asynchronous; use wait_for_compilation_done or get_compilation_errors afterwards.',
            inputSchema: {
              type: 'object',
              properties: {
                source: {
                  type: 'string',
                  description: 'The source to use (registry, github, or disk) to add the package'
                },
                packageName: {
                  type: 'string',
                  description: 'The package name to add from Unity registry (e.g. com.unity.textmeshpro)'
                },
                repositoryUrl: {
                  type: 'string',
                  description: 'The GitHub repository URL (e.g. https://github.com/username/repo.git)'
                },
                path: {
                  type: 'string',
                  description: 'The path to use (folder path for disk method or subfolder for GitHub)'
                },
                branch: {
                  type: 'string',
                  description: 'The branch to use for GitHub packages (optional)'
                },
                version: {
                  type: 'string',
                  description: 'The version to use for registry packages (optional)'
                }
              },
              required: ['source']
            }
          },
          {
            name: 'remove_package',
            description: 'Removes a package from the Unity Package Manager (Client.Remove, main thread). Resolution is asynchronous.',
            inputSchema: {
              type: 'object',
              properties: {
                packageName: {
                  type: 'string',
                  description: 'The package name to remove (e.g. com.cysharp.r3)'
                }
              },
              required: ['packageName']
            }
          },
          {
            name: 'resolve_packages',
            description: 'Forces Unity to re-resolve packages from the manifest (Client.Resolve, main thread). Use after editing Packages/manifest.json externally so changes are picked up without deleting packages-lock.json or restarting.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'run_tests',
            description: 'Runs Unity Test Framework tests (EditMode or PlayMode). Tests run asynchronously - use queryOnly=true to poll for results after starting.',
            inputSchema: {
              type: 'object',
              properties: {
                testMode: {
                  type: 'string',
                  enum: ['EditMode', 'PlayMode'],
                  default: 'EditMode',
                  description: 'The test mode to run (EditMode or PlayMode). Default: EditMode'
                },
                testFilter: {
                  type: 'string',
                  description: 'Namespace, class or full test name to run (with namespace, e.g. MyNs.MyTests or MyNs.MyTests.MyCase). Everything under it runs. Omit to run all tests.'
                },
                returnOnlyFailures: {
                  type: 'boolean',
                  default: true,
                  description: 'Only include failed tests in results. Default: true'
                },
                returnWithLogs: {
                  type: 'boolean',
                  default: false,
                  description: 'Include test output logs in results. Default: false'
                },
                queryOnly: {
                  type: 'boolean',
                  default: false,
                  description: 'If true, do not start new tests - only return the last test run results and status.'
                }
              }
            }
          },
          {
            name: 'add_asset_to_scene',
            description: 'Adds an asset from the AssetDatabase to the Unity scene',
            inputSchema: {
              type: 'object',
              properties: {
                assetPath: {
                  type: 'string',
                  description: 'The path of the asset in the AssetDatabase'
                },
                guid: {
                  type: 'string',
                  description: 'The GUID of the asset'
                },
                parentPath: {
                  type: 'string',
                  description: 'The path of the parent GameObject in the hierarchy'
                },
                parentId: {
                  type: 'number',
                  description: 'The instance ID of the parent GameObject'
                },
                position: {
                  type: 'object',
                  description: 'Position in the scene (defaults to Vector3.zero)',
                  properties: {
                    x: {
                      type: 'number',
                      default: 0,
                      description: 'X position in the scene'
                    },
                    y: {
                      type: 'number',
                      default: 0,
                      description: 'Y position in the scene'
                    },
                    z: {
                      type: 'number',
                      default: 0,
                      description: 'Z position in the scene'
                    }
                  }
                }
              }
            }
          },
          {
            name: 'hot_reload',
            description: 'Performs hot reload of Unity scripts and assets. This triggers script recompilation and asset refresh without stopping play mode if possible.',
            inputSchema: {
              type: 'object',
              properties: {
                saveAssets: {
                  type: 'boolean',
                  default: true,
                  description: 'Whether to save all modified assets before reloading (recommended: true)'
                },
                optimized: {
                  type: 'boolean',
                  default: true,
                  description: 'Whether to use optimized recompilation (scripts only) or full asset refresh (recommended: true for faster reload)'
                }
              }
            }
          },
          {
            name: 'force_compilation',
            description: 'Forces Unity to recompile all scripts and refresh all assets. More thorough than hot_reload but slower.',
            inputSchema: {
              type: 'object',
              properties: {
                forceUpdate: {
                  type: 'boolean',
                  default: true,
                  description: 'Whether to force update all assets during compilation (recommended: true)'
                }
              }
            }
          },
          {
            name: 'check_compilation_status',
            description: 'Checks the current compilation status of Unity, including whether it is compiling, playing, or ready.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'enter_play_mode',
            description: 'Enters Play Mode in the Unity Editor. Does not depend on window focus (uses EditorApplication.isPlaying on the main thread), so it works headless/unfocused. Refuses while compiling or already playing.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'exit_play_mode',
            description: 'Exits Play Mode in the Unity Editor (returns to Edit Mode). Focus-independent.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'get_play_state',
            description: 'Returns the current Editor play state (isPlaying, isPaused, isCompiling).',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'restart_editor',
            description: 'Restarts the Unity Editor on the current project (EditorApplication.OpenProject). The MCP server drops and returns after Unity relaunches. Useful after manifest/package changes that need a clean reload.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'clear_console',
            description: 'Clears the Unity Editor console logs.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'set_game_view_display',
            description: 'Changes which Display the Game View renders (the "Display 1/2/..." dropdown). Useful when a UIDocument/PanelSettings or camera targets a specific display. display is 0-based (0 = Display 1).',
            inputSchema: {
              type: 'object',
              properties: {
                display: {
                  type: 'integer',
                  default: 0,
                  description: '0-based display index (0 = Display 1, 1 = Display 2, ...).'
                }
              }
            }
          },
          {
            name: 'wait_for_compilation_done',
            description: 'Blocks until Unity finishes the current compilation, then returns the result snapshot. Use this instead of polling check_compilation_status. If Unity is not currently compiling, waits up to graceMs for one to start (handles the race after force_compilation/hot_reload), then returns immediately if no compile begins.',
            inputSchema: {
              type: 'object',
              properties: {
                timeoutMs: {
                  type: 'number',
                  default: 60000,
                  description: 'Maximum time in milliseconds to wait for compilation to finish. Default 60000.'
                },
                graceMs: {
                  type: 'number',
                  default: 1500,
                  description: 'If not currently compiling, time in milliseconds to wait for a compile to start before returning. Default 1500.'
                }
              }
            }
          },
          {
            name: 'build_player',
            description: 'Triggers a Unity Player build asynchronously and returns immediately. Pair with wait_for_build_done to block until completion. Returns a snapshot of the build state.',
            inputSchema: {
              type: 'object',
              properties: {
                outputPath: {
                  type: 'string',
                  description: 'Absolute path to the player executable to write (e.g., D:/Builds/MyGame/MyGame.exe).'
                },
                target: {
                  type: 'string',
                  description: "Unity BuildTarget enum name. Common values: StandaloneWindows64, StandaloneOSX, StandaloneLinux64, Android, iOS, WebGL. Default StandaloneWindows64."
                },
                scenes: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Optional explicit scene paths (e.g., Assets/Scenes/Main.unity). If omitted, uses enabled scenes from EditorBuildSettings.'
                },
                development: {
                  type: 'boolean',
                  default: false,
                  description: 'If true, builds with BuildOptions.Development.'
                },
                autoRunPlayer: {
                  type: 'boolean',
                  default: false,
                  description: 'If true, launches the built player after a successful build.'
                }
              },
              required: ['outputPath']
            }
          },
          {
            name: 'wait_for_build_done',
            description: 'Blocks until the most recent build (started via build_player) finishes, then returns the full report. Always use this instead of polling get_build_status.',
            inputSchema: {
              type: 'object',
              properties: {
                timeoutMs: {
                  type: 'number',
                  default: 600000,
                  description: 'Maximum time in milliseconds to wait. Default 600000 (10 min).'
                },
                pollMs: {
                  type: 'number',
                  default: 500,
                  description: 'Internal polling interval in milliseconds. Default 500.'
                }
              }
            }
          },
          {
            name: 'get_build_status',
            description: 'Returns the current build state (running flag, last report, errors). Use wait_for_build_done instead of polling this in a loop.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'compile_player_scripts',
            description: 'Compiles only the scripts for a Player target (PlayerBuildInterface.CompilePlayerScripts) - no shaders, no scenes, so it is much faster than build_player. Use it to find compile errors that only appear in Player builds even though the Editor compiles fine (e.g. a Runtime asmdef using UnityEditor, code outside #if UNITY_EDITOR). Starts asynchronously and returns immediately; follow it with wait_for_player_scripts_done. Output goes to <project>/Temp/ClaudeCodeMCP/PlayerScripts and is deleted afterwards. The result has success, assemblyCount, errors[{file,line,column,message,assembly}], warningCount, otherErrors (non-compiler errors logged during the run, e.g. asmdef setup errors) and durationMs. warningCount only covers assemblies that were actually recompiled (assembliesRecompiled); assemblies Bee considered up to date (assembliesUpToDate) report no warnings. Errors are always reported.',
            inputSchema: {
              type: 'object',
              properties: {
                target: {
                  type: 'string',
                  description: 'Unity BuildTarget enum name (e.g. StandaloneWindows64, StandaloneOSX, StandaloneLinux64, Android, iOS, WebGL). Default StandaloneWindows64. The platform module must be installed.'
                },
                development: {
                  type: 'boolean',
                  default: false,
                  description: 'If true, compiles with ScriptCompilationOptions.DevelopmentBuild (DEVELOPMENT_BUILD defined).'
                },
                extraScriptingDefines: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Optional extra scripting define symbols for this compile only (ScriptCompilationSettings.extraScriptingDefines).'
                }
              }
            }
          },
          {
            name: 'wait_for_player_scripts_done',
            description: 'Blocks until the most recent compile_player_scripts finishes, then returns its result (timedOut=true if still running; call again to keep waiting). Use this instead of polling get_player_scripts_status.',
            inputSchema: {
              type: 'object',
              properties: {
                timeoutMs: {
                  type: 'number',
                  default: 240000,
                  description: 'Maximum wait in ms. Default 240000 (stays under the 300 s HTTP response limit of this bridge).'
                },
                pollMs: {
                  type: 'number',
                  default: 500,
                  description: 'Internal polling interval in milliseconds. Default 500.'
                }
              }
            }
          },
          {
            name: 'get_player_scripts_status',
            description: 'Returns the state of the most recent compile_player_scripts (running flag and, once finished, the same result as wait_for_player_scripts_done). Use wait_for_player_scripts_done instead of polling this in a loop.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'export_package',
            description: 'Exports asset paths to a .unitypackage. Starts asynchronously and returns immediately - follow it with wait_for_export_done. Dependency collection is off by default so the package contains exactly what was asked for.',
            inputSchema: {
              type: 'object',
              properties: {
                outputPath: {
                  type: 'string',
                  description: 'Absolute path of the .unitypackage to write (e.g., D:/Export/MyPackage.unitypackage). Missing directories are created.'
                },
                assetPaths: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Project-relative paths to export - folders or individual assets (e.g., ["Assets/MyFolder", "Assets/Other/Thing.prefab"]).'
                },
                excludePaths: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Project-relative paths to leave out. A folder here drops everything beneath it. Requires recurse=true.'
                },
                recurse: {
                  type: 'boolean',
                  default: true,
                  description: 'Include the contents of the folders in assetPaths. Default true.'
                },
                includeDependencies: {
                  type: 'boolean',
                  default: false,
                  description: 'Also pull in every asset the selection references. Default false, because it makes the resulting contents hard to predict.'
                }
              },
              required: ['outputPath', 'assetPaths']
            }
          },
          {
            name: 'wait_for_export_done',
            description: 'Blocks until the most recent export (started via export_package) finishes, then returns the result including the written file size. Always use this instead of polling get_export_status.',
            inputSchema: {
              type: 'object',
              properties: {
                timeoutMs: {
                  type: 'number',
                  default: 600000,
                  description: 'Maximum time in milliseconds to wait. Default 600000 (10 min).'
                },
                pollMs: {
                  type: 'number',
                  default: 500,
                  description: 'Internal polling interval in milliseconds. Default 500.'
                }
              }
            }
          },
          {
            name: 'get_export_status',
            description: 'Returns the current .unitypackage export state (running flag, output path, size). Use wait_for_export_done instead of polling this in a loop.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'get_compilation_errors',
            description: 'Retrieves the latest compilation errors and warnings from Unity\'s compilation pipeline.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'delete_gameobject',
            description: 'Deletes a GameObject from the Unity scene by path or instance ID. Supports undo.',
            inputSchema: {
              type: 'object',
              properties: {
                objectPath: {
                  type: 'string',
                  description: 'The path or name of the GameObject to delete (e.g. "Main Camera")'
                },
                instanceId: {
                  type: 'number',
                  description: 'The instance ID of the GameObject to delete'
                }
              }
            }
          },
          {
            name: 'remove_component',
            description: 'Removes a component from a GameObject in the Unity scene. Supports undo.',
            inputSchema: {
              type: 'object',
              properties: {
                objectPath: {
                  type: 'string',
                  description: 'The path or name of the GameObject (e.g. "Main Camera")'
                },
                instanceId: {
                  type: 'number',
                  description: 'The instance ID of the GameObject'
                },
                componentName: {
                  type: 'string',
                  description: 'The name of the component to remove (e.g. "Rigidbody", "BoxCollider")'
                }
              },
              required: ['componentName']
            }
          },
          {
            name: 'dump_scene_hierarchy',
            description: 'Dumps a scene\'s structure for planning work: hierarchy paths up to maxDepth, active state, component type names (Transform/MeshFilter/renderers omitted unless listed in componentFilter), camera output (Display / RenderTexture), light type and URP rendering layers, missing-script count, prefab-instance roots. Opens a not-loaded scene additively and closes it without saving (refused in Play Mode). Returns structured JSON plus an indented text outline; optionally writes the text to outputPath.',
            inputSchema: {
              type: 'object',
              properties: {
                scenePath: {
                  type: 'string',
                  description: 'Scene asset path (e.g. "Assets/Scenes/Main.unity"). Omit to dump all open scenes.'
                },
                maxDepth: {
                  type: 'number',
                  description: 'Hierarchy depth to expand (0 = roots only). Deeper children are summarized as "+N children". Default 2.'
                },
                includeInactive: {
                  type: 'boolean',
                  description: 'Include inactive GameObjects (shown as "(inactive)"). Default true.'
                },
                componentFilter: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Only list these component type names (e.g. ["Animator","Camera"]). Omit to list all except Transform/RectTransform/MeshFilter/MeshRenderer/SkinnedMeshRenderer/CanvasRenderer.'
                },
                maxNodes: {
                  type: 'number',
                  description: 'Stop after this many GameObjects (response size guard). Default 2000.'
                },
                outputPath: {
                  type: 'string',
                  description: 'Optional file path to also write the text outline to (UTF-8).'
                }
              }
            }
          },
          {
            name: 'play_animation_clip',
            description: 'Play Mode only. Applies an AnimationClip (a .anim or a clip inside an FBX, Humanoid included) to an Animator through a manual PlayableGraph, evaluated after the Animator\'s own update and before LateUpdate scripts, so runtime corrections still apply on top. Keeps playing (or holding) until stop_animation_clip or exiting Play Mode. Use disableComponents for live receivers that would overwrite the pose.',
            inputSchema: {
              type: 'object',
              properties: {
                target: VIEW_PROPERTIES.target,
                clipPath: { type: 'string', description: 'Asset path of the .anim / .fbx (e.g. Assets/Motion/take01.fbx).' },
                clipName: { type: 'string', description: 'Clip name inside clipPath; required when it holds several clips.' },
                time: { type: 'number', description: 'Clip time in seconds to start from. Default 0.' },
                speed: { type: 'number', description: 'Playback speed multiplier. Default 1.' },
                advance: { type: 'boolean', description: 'true = advance with game time (default); false = hold the pose at time.' },
                disableComponents: VIEW_PROPERTIES.disableComponents,
                hideObjects: VIEW_PROPERTIES.hideObjects
              },
              required: ['target', 'clipPath']
            }
          },
          {
            name: 'stop_animation_clip',
            description: 'Removes the clip applied by play_animation_clip and restores the components/objects it disabled or hid. Omit target to stop all. A clip driven by a running view recording is not affected.',
            inputSchema: {
              type: 'object',
              properties: {
                target: { type: 'string', description: 'Hierarchy path used with play_animation_clip. Omit for all.' }
              }
            }
          },
          {
            name: 'capture_views',
            description: 'Renders the character from one or more angles (relative to its face front) into a single PNG, views side by side, with temporary cameras that only see the target\'s layers. In Play Mode the shot is taken on the next frame after skinning (rendering inside LateUpdate would show the previous frame\'s skinned mesh, so hand-held props look detached). Edit Mode and paused Play Mode shoot immediately. Returns the front method used. Also works on objects without an Animator (sets, props): pass front root or world, and fit=true to frame them.',
            inputSchema: {
              type: 'object',
              properties: Object.assign({
                outputPath: { type: 'string', description: 'PNG path to write. Missing directories are created.' },
                fit: { type: 'boolean', description: 'Aim at the center of the target\'s active, enabled renderers and set the distance so their bounds fit the first view (5% margin). Overrides distance and focusOffset; the result reports fitDistance and fitFocusOffset. Hidden objects (hideObjects) are left out. Default false.' }
              }, VIEW_PROPERTIES),
              required: ['target', 'outputPath']
            }
          },
          {
            name: 'start_view_recording',
            description: 'Play Mode only. Records numbered PNG frames (frame_00000.png ...) at a fixed fps (Time.captureFramerate, so physics and spring bones step at 1/fps regardless of real speed) from one or more angles after skinning, plus recording.json at the end. With clipPath it drives that clip from startTime to endTime itself (a clip applied to the same Animator by play_animation_clip is suspended and restored afterwards, and play/stop_animation_clip cannot touch the clip of the recording); without it, it records the current motion for duration seconds. Returns immediately: follow with wait_for_view_recording_done, then turn frames into mp4 with ffmpeg.',
            inputSchema: {
              type: 'object',
              properties: Object.assign({
                outputDir: { type: 'string', description: 'Folder for the frames. Refuses a folder that already has frame_*.png unless overwrite=true.' },
                overwrite: { type: 'boolean', description: 'Delete existing frame_*.png and recording.json in outputDir first. Default false.' },
                fps: { type: 'number', description: 'Frames per second of game time, integer (Time.captureFramerate). Default 30.' },
                clipPath: { type: 'string', description: 'Clip to drive during the recording (.anim / .fbx). Omit to record the current motion.' },
                clipName: { type: 'string', description: 'Clip name inside clipPath when it holds several.' },
                startTime: { type: 'number', description: 'Clip time (s) of the first frame. Default 0.' },
                endTime: { type: 'number', description: 'Clip time (s) where recording stops (exclusive). Default clip length.' },
                speed: { type: 'number', description: 'Clip speed. Default 1.' },
                duration: { type: 'number', description: 'Seconds to record when clipPath is omitted.' },
                preroll: { type: 'number', description: 'Seconds simulated before startTime without writing frames, so spring bones settle after jumping into the clip. Default 0.' }
              }, VIEW_PROPERTIES),
              required: ['target', 'outputDir']
            }
          },
          {
            name: 'get_view_recording_status',
            description: 'Returns the view recording state (recording / finishing / completed / stopped / failed), frames captured and written, output folder, file pattern, front method and timing. Use wait_for_view_recording_done instead of polling.',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'wait_for_view_recording_done',
            description: 'Blocks until the current view recording has captured and written every frame, then returns the status (timedOut=true if still running). Call again to keep waiting.',
            inputSchema: {
              type: 'object',
              properties: {
                timeoutMs: { type: 'number', description: 'Maximum wait in ms. Default 240000 (stays under the 300 s HTTP response limit of this bridge).' }
              }
            }
          },
          {
            name: 'stop_view_recording',
            description: 'Stops the view recording early. Frames already captured are still written; disabled components, hidden objects, skin settings and captureFramerate are restored.',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'get_gameobject_info',
            description: 'Gets detailed information about a GameObject including Transform, components list, hierarchy info, and properties.',
            inputSchema: {
              type: 'object',
              properties: {
                objectPath: {
                  type: 'string',
                  description: 'The path or name of the GameObject (e.g. "Main Camera")'
                },
                instanceId: {
                  type: 'number',
                  description: 'The instance ID of the GameObject'
                }
              }
            }
          },
          {
            name: 'get_component_properties',
            description: 'Gets all serialized property values of a specific component on a GameObject.',
            inputSchema: {
              type: 'object',
              properties: {
                objectPath: {
                  type: 'string',
                  description: 'The path or name of the GameObject (e.g. "Main Camera")'
                },
                instanceId: {
                  type: 'number',
                  description: 'The instance ID of the GameObject'
                },
                componentName: {
                  type: 'string',
                  description: 'The name of the component to inspect (e.g. "Camera", "Rigidbody", "Transform")'
                }
              },
              required: ['componentName']
            }
          },
          {
            name: 'save_scene',
            description: 'Saves the currently active scene.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'open_scene',
            description: 'Opens a scene by its asset path. WARNING: by default, unsaved changes in the currently active scene are SAVED to its .unity file before switching (no dialog). Pass reloadFromDisk=true to drop them instead (e.g. after temporary edits for verification).',
            inputSchema: {
              type: 'object',
              properties: {
                scenePath: {
                  type: 'string',
                  description: 'The asset path of the scene to open (e.g. "Assets/Scenes/MainScene.unity")'
                },
                additive: {
                  type: 'boolean',
                  description: 'Whether to open the scene additively (keeping current scene loaded). Default: false'
                },
                reloadFromDisk: {
                  type: 'boolean',
                  description: 'Discard unsaved changes of the active scene instead of saving them, and load scenePath from disk (also re-reads the same scene). Default: false (save first).'
                }
              },
              required: ['scenePath']
            }
          },
          {
            name: 'find_assets',
            description: 'Searches the AssetDatabase for assets matching a filter. Uses Unity AssetDatabase.FindAssets syntax.',
            inputSchema: {
              type: 'object',
              properties: {
                filter: {
                  type: 'string',
                  description: 'Search filter string (e.g. "Player", "t:Material wood")'
                },
                type: {
                  type: 'string',
                  description: 'Asset type filter (e.g. "Material", "Prefab", "Scene", "Texture2D", "Script")'
                },
                searchInFolder: {
                  type: 'string',
                  description: 'Limit search to a specific folder (e.g. "Assets/Prefabs")'
                },
                limit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 200,
                  description: 'Maximum number of results to return (default: 50)'
                }
              }
            }
          },
          {
            name: 'create_material',
            description: 'Creates a new Material asset with the specified shader and color.',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the material (default: "New Material")'
                },
                shader: {
                  type: 'string',
                  description: 'Shader name (e.g. "Standard", "Universal Render Pipeline/Lit", "Unlit/Color"). Default: "Standard"'
                },
                savePath: {
                  type: 'string',
                  description: 'Asset path to save the material (e.g. "Assets/Materials/MyMaterial.mat"). Default: "Assets/{name}.mat"'
                },
                color: {
                  type: 'object',
                  description: 'Main color for the material (RGBA, 0-1 range)',
                  properties: {
                    r: { type: 'number', description: 'Red (0-1)' },
                    g: { type: 'number', description: 'Green (0-1)' },
                    b: { type: 'number', description: 'Blue (0-1)' },
                    a: { type: 'number', description: 'Alpha (0-1, default: 1)' }
                  }
                }
              }
            }
          },
          {
            name: 'get_material_properties',
            description: 'Gets all shader properties of a Material asset with their current values, types, and metadata (range limits, texture info, keywords).',
            inputSchema: {
              type: 'object',
              properties: {
                assetPath: {
                  type: 'string',
                  description: 'The asset path of the material (e.g. "Assets/Materials/MyMaterial.mat")'
                },
                guid: {
                  type: 'string',
                  description: 'The GUID of the material asset (alternative to assetPath)'
                }
              }
            }
          },
          {
            name: 'set_material_property',
            description: 'Sets a shader property on a Material asset. Supports Float, Int, Color, Vector, Texture, Range, and Keyword types. Also supports setting renderQueue. Supports undo.',
            inputSchema: {
              type: 'object',
              properties: {
                assetPath: {
                  type: 'string',
                  description: 'The asset path of the material (e.g. "Assets/Materials/MyMaterial.mat")'
                },
                guid: {
                  type: 'string',
                  description: 'The GUID of the material asset (alternative to assetPath)'
                },
                propertyName: {
                  type: 'string',
                  description: 'The shader property name (e.g. "_Color", "_MainTex", "_Metallic", "_Glossiness", "renderQueue")'
                },
                propertyType: {
                  type: 'string',
                  enum: ['Float', 'Int', 'Color', 'Vector', 'Texture', 'Range', 'Keyword'],
                  description: 'The type of the property. If omitted, auto-detected from shader. Use "Keyword" to toggle shader keywords.'
                },
                value: {
                  description: 'The value to set. Format depends on propertyType: Float/Range=number, Int=integer, Color={r,g,b,a}, Vector={x,y,z,w}, Texture={path,guid,offset?,scale?} or "path" string, Keyword=boolean (enable/disable).'
                },
                keyword: {
                  type: 'string',
                  description: 'The shader keyword name (only used when propertyType is "Keyword", e.g. "_EMISSION", "_NORMALMAP")'
                }
              }
            }
          },
          {
            name: 'invoke_method',
            description: 'Invokes a static or instance method via reflection (generic editor-automation primitive). Use it to call project-side editor routines such as build/migration helpers (e.g. a class that uses PrefabUtility.LoadPrefabContents/SaveAsPrefabAsset), VcamRigBuilder.Generate, etc. Method arguments are JSON values converted to the parameter types, including UnityEngine.Object references resolved by instanceId / assetPath / guid / objectPath. WARNING: this can run arbitrary editor code; intended for trusted local development only.',
            inputSchema: {
              type: 'object',
              properties: {
                typeName: {
                  type: 'string',
                  description: 'Fully-qualified or simple type name declaring the method (e.g. "vortex.VcamRigBuilder" or "VcamRigBuilder")'
                },
                methodName: {
                  type: 'string',
                  description: 'The method name to invoke. Overloads are disambiguated by the number of args.'
                },
                args: {
                  type: 'array',
                  description: 'Ordered method arguments as JSON values. Primitives/enums/Vector3/etc. convert directly; objects with {instanceId|assetPath|guid|objectPath[,componentName]} resolve to UnityEngine.Object references.',
                  items: {}
                },
                target: {
                  description: 'For instance methods: the object the method is called on, given as instanceId (number) or {instanceId|assetPath|guid|objectPath[,componentName]}. Omit for static methods.'
                }
              },
              required: ['typeName', 'methodName']
            }
          },
          {
            name: 'create_asset',
            description: 'Creates a ScriptableObject asset (ScriptableObject.CreateInstance + AssetDatabase.CreateAsset) at the given project path, optionally setting initial field values. Returns the created asset path and GUID.',
            inputSchema: {
              type: 'object',
              properties: {
                typeName: {
                  type: 'string',
                  description: 'Fully-qualified or simple ScriptableObject type name (e.g. "vortex.CameraRigProfile")'
                },
                path: {
                  type: 'string',
                  description: 'Destination asset path, must start with "Assets/" or "Packages/" (e.g. "Assets/Profiles/Cam01.asset")'
                },
                data: {
                  type: 'object',
                  description: 'Optional initial field values. Same value semantics as update_component (UnityEngine.Object refs, nested lists/POCOs supported).'
                },
                unique: {
                  type: 'boolean',
                  description: 'If true (default), GenerateUniqueAssetPath avoids overwriting an existing asset at path.'
                }
              },
              required: ['typeName', 'path']
            }
          },
          {
            name: 'set_object_properties',
            description: 'Sets fields/properties on any UnityEngine.Object — a component OR a standalone asset (e.g. a ScriptableObject). Generalizes update_component to assets. Resolves object references / nested lists / POCOs the same way update_component does, records Undo, marks dirty, and saves the asset if it is on disk.',
            inputSchema: {
              type: 'object',
              properties: {
                target: {
                  description: 'The object to modify, given as instanceId (number) or {instanceId|assetPath|guid|objectPath[,componentName]}. May also be supplied via the top-level instanceId/assetPath/guid/objectPath fields.'
                },
                instanceId: { type: 'number', description: 'Target by instance ID (alternative to target).' },
                assetPath: { type: 'string', description: 'Target an asset by path (alternative to target).' },
                guid: { type: 'string', description: 'Target an asset by GUID (alternative to target).' },
                objectPath: { type: 'string', description: 'Target a scene GameObject by path (alternative to target).' },
                componentName: { type: 'string', description: 'When objectPath resolves a GameObject, pick this component as the target.' },
                typeName: { type: 'string', description: 'Optional type hint used when loading an asset by path/guid.' },
                data: {
                  type: 'object',
                  description: 'Object of field/property names to values. Same value semantics as update_component.'
                }
              },
              required: ['data']
            }
          }
        ]
      };
    });

    // List available resources
    this.server.setRequestHandler(ListResourcesRequestSchema, async () => {
      return {
        resources: [
          {
            uri: 'unity://scenes_hierarchy',
            mimeType: 'application/json',
            name: 'Scene Hierarchy',
            description: 'Current Unity scene hierarchy with all GameObjects'
          }
        ]
      };
    });

    // Read resource
    this.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const { uri } = request.params;

      if (uri === 'unity://scenes_hierarchy') {
        try {
          const base = await this.getUnityUrl();
          const response = await fetch(`${base}/mcp/resources/scenes_hierarchy`);
          const data = await response.json();
          
          return {
            contents: [
              {
                uri: uri,
                mimeType: 'application/json',
                text: JSON.stringify(data, null, 2)
              }
            ]
          };
        } catch (error) {
          throw new Error(`Failed to fetch scene hierarchy: ${error.message}`);
        }
      }

      throw new Error(`Unknown resource: ${uri}`);
    });

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        // Map tool names to Unity endpoints
        const endpoint = `/mcp/tools/${name}`;
        
        console.error(`[MCP Unity] Calling tool: ${name} with args:`, JSON.stringify(args));
        
        const base = await this.getUnityUrl();
        const response = await fetch(`${base}${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(args || {}),
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const data = await response.json();
        console.error(`[MCP Unity] Tool response for: ${name}`);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(data, null, 2)
            }
          ]
        };
      } catch (error) {
        console.error(`[MCP Unity] Tool call failed: ${error.message}`);
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error.message}`
            }
          ],
          isError: true
        };
      }
    });
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('[MCP Unity] Server started. Unity project root:', this.projectRoot || '(unresolved)');
  }
}

// Start the server
const server = new ClaudeCodeMCPUnityServer();
server.run().catch(console.error);