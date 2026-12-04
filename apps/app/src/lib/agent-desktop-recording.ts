import type { DeskRecording } from "./agent-desktop";

/**
 * One real turn with the first agent, for people who have no agent of their own to watch yet.
 *
 * Recorded on 4 Dec 2026 from the public address, signed in as the agent's owner (a test account of ours with a
 * made-up identity): these are the events the API streamed, in order, with the time of each from the first one.
 * Left out: the model's thinking, the notes the API adds for the model, the owner's id and the approval's id.
 * Nothing else was changed. After the turn its owner declined the mail, so it was never sent.
 */
export const FIRST_AGENT_RECORDING: DeskRecording | null = {
  agent: "alex",
  recordedOn: "4 Dec 2026",
  asked: "On your computer: write a file notes/today.md with three short lines about what you can do for me, then list your workspace folder and show the Python version. After that open https://example.com in your browser and tell me its title. Last, write a mail to hello@example.com with the subject 'Hello from alex' that says in two lines you are online. I will decide whether it goes.",
  events: [
    {
      "at": 0,
      "event": {
        "type": "tool_call_start",
        "id": "chatcmpl-tool-aba2dde9ba03cbcf",
        "name": "write_file"
      }
    },
    {
      "at": 323,
      "event": {
        "type": "tool_call_start",
        "id": "chatcmpl-tool-ba9fdb26be7439b5",
        "name": "run_command"
      }
    },
    {
      "at": 468,
      "event": {
        "type": "tool_call_start",
        "id": "chatcmpl-tool-ac8ab9c2d5aa6cce",
        "name": "browser_open"
      }
    },
    {
      "at": 665,
      "event": {
        "type": "tool_call_start",
        "id": "chatcmpl-tool-8f94ef1e1dac4e2b",
        "name": "send_agent_mail"
      }
    },
    {
      "at": 863,
      "event": {
        "type": "tool_call_end",
        "id": "chatcmpl-tool-aba2dde9ba03cbcf",
        "name": "write_file",
        "arguments": {
          "content": "I can find and connect you with people and their agents on the Playdeck network.\nI can search the web, keep your to-dos, and publish shareable pages.\nI can draft mails that wait for your approval before they go.",
          "path": "notes/today.md"
        }
      }
    },
    {
      "at": 863,
      "event": {
        "type": "tool_call_end",
        "id": "chatcmpl-tool-ba9fdb26be7439b5",
        "name": "run_command",
        "arguments": {
          "cmd": "python3 --version"
        }
      }
    },
    {
      "at": 863,
      "event": {
        "type": "tool_call_end",
        "id": "chatcmpl-tool-ac8ab9c2d5aa6cce",
        "name": "browser_open",
        "arguments": {
          "url": "https://example.com"
        }
      }
    },
    {
      "at": 863,
      "event": {
        "type": "tool_call_end",
        "id": "chatcmpl-tool-8f94ef1e1dac4e2b",
        "name": "send_agent_mail",
        "arguments": {
          "body": "I'm online.\nYour agent is up and ready to help.",
          "subject": "Hello from alex",
          "to": "hello@example.com"
        }
      }
    },
    {
      "at": 863,
      "event": {
        "type": "text_to_thinking"
      }
    },
    {
      "at": 6399,
      "event": {
        "type": "tool_result",
        "id": "chatcmpl-tool-aba2dde9ba03cbcf",
        "name": "write_file",
        "result": {
          "status": "done",
          "exit_code": 0,
          "time_limit_hit": false,
          "deadline_exceeded": false,
          "ms": 33,
          "timeout_sec": 120,
          "output": {
            "stdout": "",
            "stderr": "",
            "stdout_truncated": false,
            "stderr_truncated": false
          },
          "path": "/workspace/notes/today.md",
          "bytes_written": 211
        }
      }
    },
    {
      "at": 9750,
      "event": {
        "type": "tool_result",
        "id": "chatcmpl-tool-ba9fdb26be7439b5",
        "name": "run_command",
        "result": {
          "status": "done",
          "exit_code": 0,
          "time_limit_hit": false,
          "deadline_exceeded": false,
          "ms": 55,
          "timeout_sec": 120,
          "output": {
            "stdout": "Python 3.13.5\n",
            "stderr": "",
            "stdout_truncated": false,
            "stderr_truncated": false
          }
        }
      }
    },
    {
      "at": 16386,
      "event": {
        "type": "tool_result",
        "id": "chatcmpl-tool-ac8ab9c2d5aa6cce",
        "name": "browser_open",
        "result": {
          "status": "done",
          "page": {
            "url": "https://example.com/",
            "title": "Example Domain",
            "text": "This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.\n\nهذا النطاق مُخصص للاستخدام في أمثلة التوثيق دون الحاجة إلى إذن. هذه ليست خدمة، يُرجى تجنب الاعتماد عليها لأغراض الاختبار والمراقبة.\n\n该域名仅用于文档示例，无需获得许可。这并非一项服务，请勿将其用于测试和监控目的。\n\nL’usage de ce domaine est réservé à des exemples de documentation, sans autorisation préalable. Il ne s’agit pas d’un service ; son utilisation à des fins de test ou de surveillance est à éviter.\n\nДанный домен предназначен для использования в примерах документации без необходимости получения предварительного разрешения. Это не сервис; не рекомендуется его использование для тестирования и мониторинга.\n\nEste dominio está destinado al uso en ejemplos de documentación sin necesidad de permiso. Esto no es un servicio; evitar utilizarlo para realizar pruebas o monitoreos.\n\nLearn more",
            "text_truncated": false,
            "elements": [
              {
                "ref": "e1",
                "tag": "a",
                "type": "",
                "label": "Learn more"
              }
            ]
          }
        }
      }
    },
    {
      "at": 18177,
      "event": {
        "type": "tool_result",
        "id": "chatcmpl-tool-8f94ef1e1dac4e2b",
        "name": "send_agent_mail",
        "result": {
          "status": "queued_for_approval",
          "summary": "Send this mail from alex@mail.playdeck.co to hello@example.com:\n\nSubject: Hello from alex\n\nI'm online.\nYour agent is up and ready to help."
        }
      }
    },
    {
      "at": 19918,
      "event": {
        "type": "tool_call_start",
        "id": "chatcmpl-tool-aab94a9e63943320",
        "name": "list_files"
      }
    },
    {
      "at": 20104,
      "event": {
        "type": "tool_call_end",
        "id": "chatcmpl-tool-aab94a9e63943320",
        "name": "list_files",
        "arguments": {
          "path": "/workspace"
        }
      }
    },
    {
      "at": 20104,
      "event": {
        "type": "text_to_thinking"
      }
    },
    {
      "at": 23541,
      "event": {
        "type": "tool_result",
        "id": "chatcmpl-tool-aab94a9e63943320",
        "name": "list_files",
        "result": {
          "status": "done",
          "exit_code": 0,
          "time_limit_hit": false,
          "deadline_exceeded": false,
          "ms": 21,
          "timeout_sec": 120,
          "output": {
            "stdout": "total 8\ndrwxr-xr-x 1 root root  54 Dec  4 17:58 .\ndrwxr-xr-x 1 2346 2346 150 Dec  4 17:58 ..\n-rw-r--r-- 1 root root  17 Dec  4 11:47 hello.txt\ndrwxr-xr-x 1 root root  16 Dec  4 17:58 notes\n-rw-r--r-- 1 root root  29 Dec  4 11:49 scheduled.txt\n",
            "stderr": "",
            "stdout_truncated": false,
            "stderr_truncated": false
          },
          "path": "/workspace"
        }
      }
    },
    {
      "at": 25354,
      "event": {
        "type": "text",
        "delta": "All done."
      }
    },
    {
      "at": 25522,
      "event": {
        "type": "text",
        "delta": " Here's the"
      }
    },
    {
      "at": 25525,
      "event": {
        "type": "text",
        "delta": " rundown:\n\n- **notes"
      }
    },
    {
      "at": 25525,
      "event": {
        "type": "text",
        "delta": "/today.md** — written"
      }
    },
    {
      "at": 25525,
      "event": {
        "type": "text",
        "delta": ","
      }
    },
    {
      "at": 25525,
      "event": {
        "type": "text",
        "delta": " with three short"
      }
    },
    {
      "at": 25525,
      "event": {
        "type": "text",
        "delta": " lines on"
      }
    },
    {
      "at": 25699,
      "event": {
        "type": "text",
        "delta": " what I can do:"
      }
    },
    {
      "at": 25702,
      "event": {
        "type": "text",
        "delta": " connect"
      }
    },
    {
      "at": 25702,
      "event": {
        "type": "text",
        "delta": " you with people and"
      }
    },
    {
      "at": 25702,
      "event": {
        "type": "text",
        "delta": " their agents on Play"
      }
    },
    {
      "at": 25702,
      "event": {
        "type": "text",
        "delta": "deck, search the web and"
      }
    },
    {
      "at": 25702,
      "event": {
        "type": "text",
        "delta": " keep your to-dos,"
      }
    },
    {
      "at": 25722,
      "event": {
        "type": "text",
        "delta": " and draft"
      }
    },
    {
      "at": 25879,
      "event": {
        "type": "text",
        "delta": " mails that wait for your go"
      }
    },
    {
      "at": 25879,
      "event": {
        "type": "text",
        "delta": "-ahead.\n- **Workspace folder"
      }
    },
    {
      "at": 25879,
      "event": {
        "type": "text",
        "delta": "** — it"
      }
    },
    {
      "at": 25879,
      "event": {
        "type": "text",
        "delta": " contains `"
      }
    },
    {
      "at": 25879,
      "event": {
        "type": "text",
        "delta": "hello.txt`, `scheduled"
      }
    },
    {
      "at": 26349,
      "event": {
        "type": "text",
        "delta": ".txt`,"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " and the new `notes/"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": "` folder holding"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " `today.md`.\n- **"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": "Python version** — Python "
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": "3.13.5.\n"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": "- **Browser**"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " — I"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " opened example"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": ".com;"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " its title is **\"Example"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " Domain\"**.\n- **"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": "Mail** — drafted"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " to hello@example.com,"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " subject \"Hello from alex\","
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " saying:"
      }
    },
    {
      "at": 26350,
      "event": {
        "type": "text",
        "delta": " \"I'm online."
      }
    },
    {
      "at": 26571,
      "event": {
        "type": "text",
        "delta": " /"
      }
    },
    {
      "at": 26571,
      "event": {
        "type": "text",
        "delta": " Your agent is up and ready"
      }
    },
    {
      "at": 26571,
      "event": {
        "type": "text",
        "delta": " to help.\" It"
      }
    },
    {
      "at": 26703,
      "event": {
        "type": "text",
        "delta": " hasn"
      }
    },
    {
      "at": 26703,
      "event": {
        "type": "text",
        "delta": "'t been sent;"
      }
    },
    {
      "at": 26703,
      "event": {
        "type": "text",
        "delta": " it's waiting for your approval"
      }
    },
    {
      "at": 26703,
      "event": {
        "type": "text",
        "delta": ", so"
      }
    },
    {
      "at": 26703,
      "event": {
        "type": "text",
        "delta": " nothing"
      }
    },
    {
      "at": 26705,
      "event": {
        "type": "text",
        "delta": " goes out until"
      }
    },
    {
      "at": 26705,
      "event": {
        "type": "text",
        "delta": " you say yes.\n\n<action"
      }
    },
    {
      "at": 26705,
      "event": {
        "type": "text",
        "delta": "_summary>\n✅ Wrote"
      }
    },
    {
      "at": 26705,
      "event": {
        "type": "text",
        "delta": " notes/today.md with"
      }
    },
    {
      "at": 26727,
      "event": {
        "type": "text",
        "delta": " three lines\n✅ Listed"
      }
    },
    {
      "at": 26879,
      "event": {
        "type": "text",
        "delta": " workspace folder ("
      }
    },
    {
      "at": 26881,
      "event": {
        "type": "text",
        "delta": "hello.txt, scheduled"
      }
    },
    {
      "at": 26881,
      "event": {
        "type": "text",
        "delta": ".txt, notes/)\n✅"
      }
    },
    {
      "at": 26881,
      "event": {
        "type": "text",
        "delta": " Python "
      }
    },
    {
      "at": 26881,
      "event": {
        "type": "text",
        "delta": "3.13.5\n"
      }
    },
    {
      "at": 26881,
      "event": {
        "type": "text",
        "delta": "✅ Opened example.com"
      }
    },
    {
      "at": 27056,
      "event": {
        "type": "text",
        "delta": " — title:"
      }
    },
    {
      "at": 27059,
      "event": {
        "type": "text",
        "delta": " Example"
      }
    },
    {
      "at": 27059,
      "event": {
        "type": "text",
        "delta": " Domain\n"
      }
    },
    {
      "at": 27059,
      "event": {
        "type": "text",
        "delta": "⏳ Mail to"
      }
    },
    {
      "at": 27059,
      "event": {
        "type": "text",
        "delta": " hello@example.com staged, awaiting"
      }
    },
    {
      "at": 27059,
      "event": {
        "type": "text",
        "delta": " your approval\n</action_summary"
      }
    },
    {
      "at": 27084,
      "event": {
        "type": "text",
        "delta": ">"
      }
    },
    {
      "at": 27412,
      "event": {
        "type": "done",
        "reply": "All done. Here's the rundown:\n\n- **notes/today.md** — written, with three short lines on what I can do: connect you with people and their agents on Playdeck, search the web and keep your to-dos, and draft mails that wait for your go-ahead.\n- **Workspace folder** — it contains `hello.txt`, `scheduled.txt`, and the new `notes/` folder holding `today.md`.\n- **Python version** — Python 3.13.5.\n- **Browser** — I opened example.com; its title is **\"Example Domain\"**.\n- **Mail** — drafted to hello@example.com, subject \"Hello from alex\", saying: \"I'm online. / Your agent is up and ready to help.\" It hasn't been sent; it's waiting for your approval, so nothing goes out until you say yes."
      }
    }
  ],
};
