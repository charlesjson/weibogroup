package analysis

import (
	"os"
	"path/filepath"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

func TestSubmitRequestWireRoundTrip(t *testing.T) {
	in := &SubmitRequest{
		OwnerUserId:          "user-1",
		Kind:                 "ask",
		AccountId:            "acc-1",
		GroupId:              "grp-1",
		From:                 "2026-12-01",
		To:                   "2026-12-14",
		Question:             "What happened?",
		TimeZone:             "Asia/Shanghai",
		SummaryPrompt:        "Focus on key decisions",
		PromptProfileId:      "pp-1",
		PromptProfileVersion: 2,
		PromptProfileName:    "Default",
		ScheduleRunId:        "run-1",
		AllowSend:            true,
		ProfileId:            "11111111-1111-4111-8111-111111111111",
		Model:                "deepseek-reasoner",
		ReasoningEffort:      "high",
		ParamsJson:           `{"temperature":0.3,"maxTokens":8192}`,
	}

	raw, err := proto.Marshal(in)
	if err != nil {
		t.Fatalf("proto.Marshal failed: %v", err)
	}

	var out SubmitRequest
	if err := proto.Unmarshal(raw, &out); err != nil {
		t.Fatalf("proto.Unmarshal failed: %v", err)
	}

	if !proto.Equal(in, &out) {
		t.Fatalf("round-trip mismatch:\ngot:  %v\nwant: %v", &out, in)
	}
	if out.GetProfileId() != in.ProfileId ||
		out.GetModel() != in.Model ||
		out.GetReasoningEffort() != in.ReasoningEffort ||
		out.GetParamsJson() != in.ParamsJson {
		t.Fatalf("new field getters mismatch: profile=%q model=%q effort=%q params=%q",
			out.GetProfileId(), out.GetModel(), out.GetReasoningEffort(), out.GetParamsJson())
	}

	// Verify descriptor reflection knows all 4 new field numbers and names.
	fields := out.ProtoReflect().Descriptor().Fields()
	for num, name := range map[protoreflect.FieldNumber]protoreflect.Name{
		15: "profile_id",
		16: "model",
		17: "reasoning_effort",
		18: "params_json",
	} {
		fd := fields.ByNumber(num)
		if fd == nil || fd.Name() != name {
			t.Fatalf("descriptor field %d = %v, want %q", num, fd, name)
		}
	}
}

func TestProtoCopiesAreIdentical(t *testing.T) {
	a, err := os.ReadFile("analysis.proto")
	if err != nil {
		t.Fatalf("read rpc/analysis.proto: %v", err)
	}
	b, err := os.ReadFile(filepath.Join("..", "contracts", "analysis", "analysis.proto"))
	if err != nil {
		t.Fatalf("read contracts/analysis/analysis.proto: %v", err)
	}
	if string(a) != string(b) {
		t.Fatal("rpc/analysis.proto and contracts/analysis/analysis.proto diverged")
	}
}
