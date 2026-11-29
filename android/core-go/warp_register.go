package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/sirupsen/logrus"
)

// Cloudflare WARP 匿名注册端点。与桌面端 src-tauri/src/credential.rs 保持一致：
// 匿名、免费、不需要邮箱，只换一对设备密钥 + 隧道地址。
// 用独享身份而不是内置共享密钥，避免多人共用一个设备身份互相顶掉。
const (
	warpRegURL     = "https://api.cloudflareclient.com/v0a2158/reg"
	warpClientVer  = "a-6.30-3596"
	warpDefaultEP  = "162.159.192.1"
	warpEndpointPo = 2408
)

// warpCred 的字段名必须与前端 WarpCredential（camelCase）一致，
// 否则 saveCredential/loadCredential 两边对不上。
type warpCred struct {
	PrivateKey        string `json:"privateKey"`
	PeerPublicKey     string `json:"peerPublicKey"`
	AddressV4         string `json:"addressV4"`
	AddressV6         string `json:"addressV6"`
	EndpointHost      string `json:"endpointHost"`
	EndpointPort      int    `json:"endpointPort"`
	InnerPrivateKey   string `json:"innerPrivateKey"`
	InnerEndpointHost string `json:"innerEndpointHost"`
	InnerEndpointPort int    `json:"innerEndpointPort"`
	MasquePrivateKey  string `json:"masquePrivateKey"`
	MasquePublicKey   string `json:"masquePublicKey"`
	Source            string `json:"source"`
}

type registered struct {
	privateKey   string
	peerPubKey   string
	addressV4    string
	addressV6    string
	endpointHost string
}

// genKeypair 生成一对 X25519 密钥（WireGuard 规格），私钥不出本机。
func genKeypair() (privB64, pubB64 string, err error) {
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return "", "", err
	}
	return base64.StdEncoding.EncodeToString(key.Bytes()),
		base64.StdEncoding.EncodeToString(key.PublicKey().Bytes()), nil
}

func registerOnce(client *http.Client) (*registered, error) {
	priv, pub, err := genKeypair()
	if err != nil {
		return nil, err
	}
	body, _ := json.Marshal(map[string]any{
		"key":       pub,
		"install_id": "",
		"fcm_token":  "",
		"tos":        "2021-09-14T10:00:00.000+08:00",
		"model":      "PC",
		"type":       "Windows",
		"locale":     "en_US",
	})
	req, err := http.NewRequest(http.MethodPost, warpRegURL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("CF-Client-Version", warpClientVer)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "okhttp/3.12.1")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return nil, errors.New("注册接口返回 " + resp.Status + ": " + snippet(string(raw)))
	}

	var v struct {
		Config struct {
			Peers []struct {
				PublicKey string `json:"public_key"`
				Endpoint  struct {
					V4 string `json:"v4"`
				} `json:"endpoint"`
			} `json:"peers"`
			Interface struct {
				Addresses struct {
					V4 string `json:"v4"`
					V6 string `json:"v6"`
				} `json:"addresses"`
			} `json:"interface"`
		} `json:"config"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, errors.New("注册响应解析失败: " + err.Error())
	}
	if len(v.Config.Peers) == 0 || v.Config.Peers[0].PublicKey == "" {
		return nil, errors.New("注册响应缺少 peer 公钥: " + snippet(string(raw)))
	}
	peer := v.Config.Peers[0]
	v4 := strings.Split(v.Config.Interface.Addresses.V4, "/")[0]
	if v4 == "" {
		return nil, errors.New("注册响应缺少 IPv4 地址")
	}
	host := strings.Split(peer.Endpoint.V4, ":")[0]
	if host == "" {
		host = warpDefaultEP
	}
	return &registered{
		privateKey:   priv,
		peerPubKey:   peer.PublicKey,
		addressV4:    v4,
		addressV6:    strings.Split(v.Config.Interface.Addresses.V6, "/")[0],
		endpointHost: host,
	}, nil
}

func snippet(s string) string {
	if len(s) > 160 {
		return s[:160]
	}
	return s
}

// antunRegisterWarp 为**本机**匿名注册一把独享 WARP 密钥，写成 credential.json。
// 返回空字符串表示成功；否则返回可展示给用户的错误原因。
// 走 HTTPS（TCP），不依赖 UDP，因此模拟器上也能验证。
//
//export antunRegisterWarp
func antunRegisterWarp(path *C.char) *C.char {
	target := C.GoString(path)
	client := &http.Client{Timeout: 20 * time.Second}

	outer, err := registerOnce(client)
	if err != nil {
		return C.CString(err.Error())
	}
	// 内层身份（GOOL 双层 WARP 用）失败不阻断：外层能连就行
	inner, _ := registerOnce(client)

	cred := warpCred{
		PrivateKey:        outer.privateKey,
		PeerPublicKey:     outer.peerPubKey,
		AddressV4:         outer.addressV4,
		AddressV6:         outer.addressV6,
		EndpointHost:      outer.endpointHost,
		EndpointPort:      warpEndpointPo,
		InnerEndpointPort: warpEndpointPo,
		Source:            "auto",
	}
	if inner != nil {
		cred.InnerPrivateKey = inner.privateKey
		cred.InnerEndpointHost = inner.endpointHost
	}

	blob, _ := json.MarshalIndent(cred, "", "  ")
	if err := os.MkdirAll(dirOf(target), 0o700); err != nil {
		return C.CString("创建目录失败: " + err.Error())
	}
	if err := os.WriteFile(target, blob, 0o600); err != nil {
		return C.CString("写入凭证失败: " + err.Error())
	}
	logrus.Infof("[warp] registered identity: %s -> %s", cred.AddressV4, cred.EndpointHost)
	return C.CString("")
}

// dirOf 取路径的父目录，避免为一次调用引入 path/filepath 的额外分支
func dirOf(p string) string {
	if i := strings.LastIndexByte(p, '/'); i > 0 {
		return p[:i]
	}
	return "."
}
