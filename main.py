import os, random, time, smtplib, ssl, json, urllib.request, urllib.error
from email.message import EmailMessage
import resend
from flask import Flask, request, jsonify
from flask_cors import CORS

app = Flask(__name__)
CORS(app)

resend.api_key = os.environ.get("RESEND_API_KEY", "").strip()
FROM_MAIL = os.environ.get("FROM_MAIL", "onboarding@resend.dev")  # 绑好域名后改成 no-reply@你的域名

# QQ 邮箱 SMTP（有授权码时优先使用，不需要域名）
SMTP_USER = os.environ.get("SMTP_USER", "").strip()
SMTP_PASS = os.environ.get("SMTP_PASS", "").strip()
SMTP_HOST = os.environ.get("SMTP_HOST", "smtp.qq.com")
SMTP_PORT = int(os.environ.get("SMTP_PORT", "465"))
BREVO_API_KEY = os.environ.get("BREVO_API_KEY", "").strip()
SENDER_NAME = os.environ.get("SENDER_NAME", "简 · 游戏账号中心")
MAILJET_KEY = os.environ.get("MAILJET_API_KEY", "").strip()
MAILJET_SECRET = os.environ.get("MAILJET_SECRET_KEY", "").strip()
SMTP2GO_KEY = os.environ.get("SMTP2GO_API_KEY", "").strip()
SENDGRID_KEY = os.environ.get("SENDGRID_API_KEY", "").strip()
ELASTIC_KEY = os.environ.get("ELASTIC_API_KEY", "").strip()
CODES_VIEW_KEY = os.environ.get("CODES_VIEW_KEY", "").strip()
SMTP_TIMEOUT = int(os.environ.get("SMTP_TIMEOUT", "8"))
OTP_DEV = os.environ.get("OTP_DEV", "") == "1"

codes = {}
CODE_TTL = 300   # 验证码 5 分钟有效
SEND_GAP = 60    # 同一邮箱 60 秒内不能重复发


def send_mail_brevo(to_addr: str, code: str):
    html = f"""
    <div style="font-family:-apple-system,'PingFang SC',sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2 style="margin:0 0 16px">游戏注册验证码</h2>
      <p style="color:#444">您的验证码是：</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px;color:#111;margin:8px 0 20px">{code}</p>
      <p style="color:#888;font-size:13px">5 分钟内有效，请勿泄露给他人。</p>
    </div>
    """
    payload = {
        "sender": {"email": FROM_MAIL, "name": SENDER_NAME},
        "to": [{"email": to_addr}],
        "subject": "游戏注册验证码",
        "htmlContent": html
    }
    req = urllib.request.Request(
        "https://api.brevo.com/v3/smtp/email",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "api-key": BREVO_API_KEY,
            "Content-Type": "application/json",
            "Accept": "application/json"
        },
        method="POST"
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.status


def _html(code: str) -> str:
    return f"""
    <div style="font-family:-apple-system,'PingFang SC',sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2 style="margin:0 0 16px">游戏注册验证码</h2>
      <p style="color:#444">您的验证码是：</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px;color:#111;margin:8px 0 20px">{code}</p>
      <p style="color:#888;font-size:13px">5 分钟内有效，请勿泄露给他人。</p>
    </div>
    """


def _post_json(url: str, payload: dict, headers: dict):
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.status


def send_mail_mailjet(to_addr: str, code: str):
    import base64
    auth = base64.b64encode(f"{MAILJET_KEY}:{MAILJET_SECRET}".encode()).decode()
    payload = {
        "Messages": [{
            "From": {"Email": FROM_MAIL, "Name": SENDER_NAME},
            "To": [{"Email": to_addr}],
            "Subject": "游戏注册验证码",
            "HTMLPart": _html(code)
        }]
    }
    return _post_json("https://api.mailjet.com/v3.1/send", payload, {
        "Authorization": "Basic " + auth, "Content-Type": "application/json"
    })


def send_mail_smtp2go(to_addr: str, code: str):
    payload = {
        "api_key": SMTP2GO_KEY,
        "sender": FROM_MAIL,
        "to": [to_addr],
        "subject": "游戏注册验证码",
        "html_body": _html(code)
    }
    return _post_json("https://api.smtp2go.com/v3/email/send", payload, {"Content-Type": "application/json"})


def send_mail_sendgrid(to_addr: str, code: str):
    payload = {
        "personalizations": [{"to": [{"email": to_addr}]}],
        "from": {"email": FROM_MAIL, "name": SENDER_NAME},
        "subject": "游戏注册验证码",
        "content": [{"type": "text/html", "value": _html(code)}]
    }
    return _post_json("https://api.sendgrid.com/v3/mail/send", payload, {
        "Authorization": "Bearer " + SENDGRID_KEY, "Content-Type": "application/json"
    })


def send_mail_elastic(to_addr: str, code: str):
    payload = {
        "Recipients": [{"Email": to_addr}],
        "Content": {
            "From": f"{SENDER_NAME} <{FROM_MAIL}>",
            "Subject": "游戏注册验证码",
            "Body": [{"ContentType": "HTML", "Content": _html(code), "Charset": "utf-8"}]
        }
    }
    return _post_json("https://api.elasticemail.com/v4/emails", payload, {
        "X-API-Key": ELASTIC_KEY, "Content-Type": "application/json"
    })


def send_mail_smtp(to_addr: str, code: str):
    msg = EmailMessage()
    msg["Subject"] = "游戏注册验证码"
    sender = SMTP_USER if (FROM_MAIL.endswith("resend.dev") or not FROM_MAIL) else FROM_MAIL
    msg["From"] = sender
    msg["To"] = to_addr
    msg.set_content(f"您的验证码是：{code}\n5 分钟内有效，请勿泄露给他人。")
    msg.add_alternative(f"""<div style="font-family:-apple-system,'PingFang SC',sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2>游戏注册验证码</h2>
      <p style="color:#444">您的验证码是：</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px">{code}</p>
      <p style="color:#888;font-size:13px">5 分钟内有效，请勿泄露给他人。</p>
    </div>""", subtype="html")
    ctx = ssl.create_default_context()
    with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, context=ctx, timeout=SMTP_TIMEOUT) as srv:
        srv.login(SMTP_USER, SMTP_PASS)
        srv.send_message(msg)
    return {"ok": True}


def send_mail(to_addr: str, code: str):
    html = f"""
    <div style="font-family:-apple-system,'PingFang SC',sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2 style="margin:0 0 16px">游戏注册验证码</h2>
      <p style="color:#444">您的验证码是：</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px;color:#111;margin:8px 0 20px">{code}</p>
      <p style="color:#888;font-size:13px">5 分钟内有效，请勿泄露给他人。如非本人操作，请忽略此邮件。</p>
    </div>
    """
    return resend.Emails.send({
        "from": FROM_MAIL,
        "to": [to_addr],
        "subject": "游戏注册验证码",
        "html": html,
    })


@app.route("/", methods=["GET"])
def health():
    # Render 健康检查用，必须返回 200
    return jsonify(ok=True, service="otp"), 200


@app.route("/send_code", methods=["POST"])
def send_code():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip()
    if "@" not in email or "." not in email.split("@")[-1]:
        return jsonify(ok=False, msg="邮箱格式不正确"), 400

    now = time.time()
    rec = codes.get(email)
    if rec and now - rec["last"] < SEND_GAP:
        left = int(SEND_GAP - (now - rec["last"]))
        return jsonify(ok=False, msg=f"请 {left} 秒后再试"), 429

    code = f"{random.randint(0, 999999):06d}"
    if OTP_DEV:
        print(f"[DEV] {email} => {code}", flush=True)
        codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
        return jsonify(ok=True, msg="调试模式：验证码已写入服务端日志", dev=True)
    providers = []
    if BREVO_API_KEY:
        providers.append(("Brevo", send_mail_brevo))
    if MAILJET_KEY and MAILJET_SECRET:
        providers.append(("Mailjet", send_mail_mailjet))
    if SMTP2GO_KEY:
        providers.append(("SMTP2GO", send_mail_smtp2go))
    if SENDGRID_KEY:
        providers.append(("SendGrid", send_mail_sendgrid))
    if ELASTIC_KEY:
        providers.append(("ElasticEmail", send_mail_elastic))
    for name, fn in providers:
        try:
            fn(email, code)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:180]
            print(f"[{name} ERROR]", e.code, detail, flush=True)
            continue
        except Exception as e:
            print(f"[{name} ERROR]", repr(e)[:160], flush=True)
            continue
        codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
        return jsonify(ok=True, msg="验证码已发送")
    if providers:
        return jsonify(ok=False, msg="邮件服务发送失败，请检查邮件服务配置"), 502

    if BREVO_API_KEY:
        try:
            send_mail_brevo(email, code)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:180]
            print("[BREVO ERROR]", e.code, detail, flush=True)
            return jsonify(ok=False, msg="邮件发送失败：" + detail), 502
        except Exception as e:
            print("[BREVO ERROR]", repr(e)[:160], flush=True)
            return jsonify(ok=False, msg="邮件发送失败，请稍后再试"), 502
        codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
        return jsonify(ok=True, msg="验证码已发送")

    if SMTP_USER and SMTP_PASS:
        try:
            send_mail_smtp(email, code)
        except Exception as e:
            print("[SMTP ERROR]", repr(e)[:200], flush=True)
            return jsonify(ok=False, msg="邮件发送失败（服务器网络限制），请改用 OTP_DEV=1 调试模式或换域名方案"), 500
        codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
        return jsonify(ok=True, msg="验证码已发送")
    if not resend.api_key:
        # 未配置密钥时的调试模式：不真发邮件，验证码打到日志
        print(f"[DEV] {email} => {code}", flush=True)
        codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
        return jsonify(ok=True, msg="调试模式：验证码已写入服务端日志", dev=True)
    try:
        resp = send_mail(email, code)
        print("resend resp:", resp, flush=True)
    except Exception as e:
        return jsonify(ok=False, msg=f"发送失败：{e}"), 500

    codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
    return jsonify(ok=True, msg="验证码已发送")


@app.route("/codes", methods=["GET"])
def codes_view():
    if not CODES_VIEW_KEY or request.headers.get("X-Codes-Key", "") != CODES_VIEW_KEY:
        return jsonify(ok=False, msg="forbidden"), 403
    now = time.time()
    items = []
    for email, rec in list(codes.items()):
        if rec.get("expire", 0) > now:
            items.append({"email": email, "code": rec.get("code"), "left": int(rec["expire"] - now)})
    items.sort(key=lambda x: x["left"])
    return jsonify(ok=True, list=items)


@app.route("/verify_code", methods=["POST"])
def verify_code():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip()
    code = (data.get("code") or "").strip()

    rec = codes.get(email)
    if not rec:
        return jsonify(ok=False, msg="请先获取验证码"), 400
    if time.time() > rec["expire"]:
        codes.pop(email, None)
        return jsonify(ok=False, msg="验证码已过期"), 400
    if code != rec["code"]:
        return jsonify(ok=False, msg="验证码错误"), 400

    codes.pop(email, None)
    return jsonify(ok=True, msg="验证成功")


@app.errorhandler(404)
def not_found(_e):
    return jsonify(ok=False, msg="接口不存在"), 404


@app.errorhandler(405)
def bad_method(_e):
    return jsonify(ok=False, msg="请求方法不允许"), 405


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 10000)))
