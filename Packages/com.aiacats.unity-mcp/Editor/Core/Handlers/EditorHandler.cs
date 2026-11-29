using System;
using System.Linq;
using UnityEngine;
using UnityEditor;
using UnityEditor.TestTools.TestRunner.Api;
using Newtonsoft.Json.Linq;

namespace ClaudeCodeMCP.Editor.Core.Handlers
{
    internal class ExecuteMenuItemHandler : HandlerBase
    {
        public ExecuteMenuItemHandler(MCPHttpServer server) : base(server) { }

        public override string Handle(string requestBody)
        {
            return ExecuteOnMainThread(() => {
                var request = JObject.Parse(requestBody);
                string menuPath = request["menuPath"]?.ToString();

                if (string.IsNullOrEmpty(menuPath))
                    return CreateErrorResponse("missing_menu_path", "Menu path is required");

                // Menu.GetEnabled は存在確認に使えない。メニューの検証（validate）がまだ回っていないと、
                // 実在する組み込みメニュー（Window/General/Console 等）でも false を返し、実行前に弾いてしまう
                // （実測 2026-09-29 RemoteLipSync: ドメインリロード後に全メニューが not found）。
                // 実行してみて ExecuteMenuItem の戻り値で判定し、GetEnabled は参考値として返すだけにする。
                bool menuEnabled = Menu.GetEnabled(menuPath);

                var startTime = DateTime.Now;
                bool wasCompiling = EditorApplication.isCompiling;
                bool result = EditorApplication.ExecuteMenuItem(menuPath);
                var executionTime = (DateTime.Now - startTime).TotalMilliseconds;

                if (!result)
                    return CreateErrorResponse("menu_item_not_found",
                        $"Menu item not found or failed to execute: {menuPath} (Menu.GetEnabled={menuEnabled})");

                var data = new JObject
                {
                    ["menuPath"] = menuPath,
                    ["executionTime"] = executionTime,
                    ["compilingChanged"] = EditorApplication.isCompiling != wasCompiling,
                    ["executionResult"] = result,
                    ["menuExists"] = true,
                    ["menuEnabled"] = menuEnabled
                };

                return CreateSuccessResponse("menu_item_executed", data);
            });
        }
    }

    internal class AddPackageHandler : HandlerBase
    {
        public AddPackageHandler(MCPHttpServer server) : base(server) { }

        public override string Handle(string requestBody)
        {
            // Client.Add はメインスレッド必須。listener スレッドから呼ぶと例外になるため必ずラップする。
            return ExecuteOnMainThread(() =>
            {
            var request = JObject.Parse(requestBody);
            string source = request["source"]?.ToString();

            if (string.IsNullOrEmpty(source))
                return CreateErrorResponse("missing_source", "Source is required");

            string packageId;
            switch (source.ToLower())
            {
                case "registry":
                {
                    string packageName = request["packageName"]?.ToString();
                    string version = request["version"]?.ToString();
                    if (string.IsNullOrEmpty(packageName))
                        return CreateErrorResponse("missing_package_name", "Package name is required for registry source");
                    packageId = string.IsNullOrEmpty(version) ? packageName : $"{packageName}@{version}";
                    break;
                }
                case "github":
                {
                    string repositoryUrl = request["repositoryUrl"]?.ToString();
                    string path = request["path"]?.ToString();
                    string branch = request["branch"]?.ToString();
                    if (string.IsNullOrEmpty(repositoryUrl))
                        return CreateErrorResponse("missing_repository_url", "Repository URL is required for GitHub source");
                    packageId = repositoryUrl;
                    if (!string.IsNullOrEmpty(path)) packageId += $"?path={path}";
                    if (!string.IsNullOrEmpty(branch))
                        packageId += packageId.Contains("?") ? $"&revision={branch}" : $"#revision={branch}";
                    break;
                }
                case "disk":
                {
                    string path = request["path"]?.ToString();
                    if (string.IsNullOrEmpty(path))
                        return CreateErrorResponse("missing_path", "Path is required for disk source");
                    packageId = $"file:{path}";
                    break;
                }
                default:
                    return CreateErrorResponse("invalid_source", "Source must be 'registry', 'github', or 'disk'");
            }

            UnityEditor.PackageManager.Client.Add(packageId);
            return CreateSuccessResponse("package_added", $"Package {packageId} added to Package Manager (resolving asynchronously)");
            });
        }
    }

    /// <summary>パッケージを削除する(Client.Remove、メインスレッド)。</summary>
    internal class RemovePackageHandler : HandlerBase
    {
        public RemovePackageHandler(MCPHttpServer server) : base(server) { }

        public override string Handle(string requestBody)
        {
            return ExecuteOnMainThread(() =>
            {
                var request = JObject.Parse(string.IsNullOrEmpty(requestBody) ? "{}" : requestBody);
                string packageName = request["packageName"]?.ToString();
                if (string.IsNullOrEmpty(packageName))
                    return CreateErrorResponse("missing_package_name", "packageName is required");

                UnityEditor.PackageManager.Client.Remove(packageName);
                return CreateSuccessResponse("package_removed", $"Package {packageName} removal requested (resolving asynchronously)");
            });
        }
    }

    /// <summary>manifest からパッケージを再解決する(Client.Resolve、メインスレッド)。</summary>
    internal class ResolvePackagesHandler : HandlerBase
    {
        public ResolvePackagesHandler(MCPHttpServer server) : base(server) { }

        public override string Handle(string requestBody)
        {
            return ExecuteOnMainThread(() =>
            {
                UnityEditor.PackageManager.Client.Resolve();
                return CreateSuccessResponse("packages_resolving", "Package resolution requested via Client.Resolve()");
            });
        }
    }

    internal class TestRunState
    {
        private readonly object _lock = new object();
        private JArray _lastResults;
        private bool _isRunning;
        private string _status = "idle";

        private int _passed, _failed, _skipped;

        public void OnTestRunCompleted(JArray results, int passed, int failed, int skipped)
        {
            lock (_lock)
            {
                _lastResults = results;
                _passed = passed;
                _failed = failed;
                _skipped = skipped;
                _isRunning = false;
                _status = "completed";
            }
        }

        public void StartRun()
        {
            lock (_lock)
            {
                _lastResults = null;
                _isRunning = true;
                _status = "running";
            }
        }

        public void SetError()
        {
            lock (_lock)
            {
                _isRunning = false;
                _status = "error";
            }
        }

        public bool IsRunning
        {
            get { lock (_lock) { return _isRunning; } }
        }

        public JObject GetSnapshot()
        {
            lock (_lock)
            {
                var result = new JObject
                {
                    ["status"] = _status,
                    ["isRunning"] = _isRunning
                };
                if (_lastResults != null)
                {
                    result["results"] = _lastResults;
                    // 実行全体の件数（results は失敗だけのことがある）。0 件なら絞り込みに何も当たっていない
                    result["totalCount"] = _passed + _failed + _skipped;
                    result["passedCount"] = _passed;
                    result["failedCount"] = _failed;
                    result["skippedCount"] = _skipped;
                    result["returnedCount"] = _lastResults.Count;
                }
                return result;
            }
        }
    }

    internal class RunTestsHandler : HandlerBase
    {
        private readonly TestRunState _state;

        public RunTestsHandler(MCPHttpServer server, TestRunState state) : base(server)
        {
            _state = state;
        }

        public override string Handle(string requestBody)
        {
            return ExecuteOnMainThread(() => {
                var request = JObject.Parse(requestBody);
                bool queryOnly = request["queryOnly"]?.ToObject<bool>() ?? false;

                if (queryOnly)
                    return CreateSuccessResponse("test_results", _state.GetSnapshot());

                if (_state.IsRunning)
                    return CreateErrorResponse("tests_already_running", "Tests are already running. Use queryOnly to check status.");

                string testModeStr = request["testMode"]?.ToString() ?? "EditMode";
                string testFilter = request["testFilter"]?.ToString();
                bool returnOnlyFailures = request["returnOnlyFailures"]?.ToObject<bool>() ?? true;
                bool returnWithLogs = request["returnWithLogs"]?.ToObject<bool>() ?? false;

                TestMode mode;
                switch (testModeStr.ToLower())
                {
                    case "playmode":
                    case "play":
                        mode = TestMode.PlayMode;
                        break;
                    default:
                        mode = TestMode.EditMode;
                        break;
                }

                var testRunnerApi = ScriptableObject.CreateInstance<TestRunnerApi>();
                var callback = ScriptableObject.CreateInstance<MCPTestRunCallback>();
                callback.Init(returnOnlyFailures, returnWithLogs, _state);
                testRunnerApi.RegisterCallbacks(callback);

                _state.StartRun();

                var filter = new Filter { testMode = mode };
                if (!string.IsNullOrEmpty(testFilter))
                {
                    // testNames は完全一致なので、クラス名・名前空間を渡すと 0 件になる。
                    // groupNames（正規表現。テストの完全名と親の名前に当てる）で、渡した名前そのものか、その下の全部に当てる
                    filter.groupNames = new[] { "^" + System.Text.RegularExpressions.Regex.Escape(testFilter) + @"(\.|\(|$)" };
                }

                testRunnerApi.Execute(new ExecutionSettings(filter));

                return CreateSuccessResponse("tests_started", new JObject
                {
                    ["message"] = $"Tests started in {testModeStr} mode",
                    ["testMode"] = testModeStr,
                    ["filter"] = testFilter ?? "(all)",
                    ["hint"] = "Use run_tests with queryOnly=true to check results"
                });
            });
        }
    }
}
